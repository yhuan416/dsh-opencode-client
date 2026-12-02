/**
 * dsh-opencode-client — dsh as an OpenCode client.
 *
 * OpenCode's own architecture: `opencode serve` exposes an OpenAPI HTTP server
 * "that an opencode client can use"; the TUI/web/SDK are clients of that server.
 * This plugin is another client, hosted inside dsh: server configuration, project
 * and session discovery, message reading, delegation, approval/question bridging,
 * SSE live state, and a native dsh subagent provider.
 */
import { normalizeServers, normalizeDelegateOptions, parseAllowedModels, parsePathMap } from './config.js'
import { applyFleetAllowlist, applyPolicyPatch, describeAllowlist, describePolicy, hasModelAllowlist, modelViolation } from './model-policy.js'
import { ensureApiVersion, describeApiVersion } from './http.js'
import { dshToolsAttempts, loadDshTools } from './dsh-tools.js'
import { createInteractions, questionPolicyOf } from './interactions.js'
import { createPermissionLog } from './permissions.js'
import { createEventStream } from './sse.js'
import { createObservation } from './observation.js'
import { createBoard } from './board.js'
import { normalizeServers as normalizeServerList } from './config.js'
import { createProvider, createRoutedProvider, mapDirectory } from './provider.js'
import { createLedger } from './ledger.js'
import { createDelegationRegistry } from './delegation-registry.js'
import { createAutoArchiver } from './auto-archive.js'
import { normalizeRouting } from './routing.js'
import { createRoutes, withInvalidBody } from './routes.js'
import { createAbout } from './about.js'
import { registerTools } from './tools.js'
import { collectSessionRows, readMessages, collectAgents, collectSessionInfo, collectSessionContext, shareSession, abortSession, collectStats } from './sessions.js'
import { collectModels, collectCommands, collectSkills, collectToolIds, collectReferences, runCommand, collectSessionSearch, collectMcpStatus } from './catalog.js'
import { runShell, gitStatus, gitDiff, readRemoteFile, findFiles, findText } from './workspace.js'
import { forkSession, summarize, initSession, sessionChildren } from './manage.js'
import { scheduleWarm } from './warm.js'

export const name = 'opencode-client'
export const inject = ['connection']

export async function apply(ctx, config) {
  const cfg = config === undefined || config === null ? {} : config
  const servers = normalizeServers(cfg.servers)
  for (const server of servers) {
    // Probe once at startup so the chosen API version (and any v1 fallback reason) is logged.
    ensureApiVersion(server).then(function (info) {
      const line = 'opencode-client: server ' + server.id + ' API ' + describeApiVersion(info)
      if (ctx.logger !== undefined && typeof ctx.logger.info === 'function') ctx.logger.info(line)
    }).catch(function () {})
  }
  // The first board page must not pay for a cold 7-day history scan (~9 s measured):
  // warm board / insights / activity during the first idle window (best effort,
  // unref'd timer). A profile reload cancels it when the plugin is disposed.
  scheduleWarm(servers, { delayMs: typeof cfg.warmupMs === 'number' ? cfg.warmupMs : undefined })
  // `auto` restores the pre-observation behaviour: answer requests no run owns instead of recording them.
  const permissionMode = cfg.permission === 'reject'
    ? 'reject'
    : (cfg.permission === 'auto' ? 'auto' : (cfg.permission === 'allow' || cfg.permission === 'always' ? 'allow' : 'ask'))
  const permission = permissionMode === 'reject' ? 'reject' : 'always'
  // Questions from a session dsh did not start are kept pending by default, so
  // the board's "needs you" row and the attention toast can surface them; only
  // an explicit `question: reject` dismisses them (unattended deployments).
  const questionPolicy = questionPolicyOf(cfg.question)
  const pathMap = parsePathMap(cfg.pathMap)
  const delegateOptions = normalizeDelegateOptions(cfg.delegate)
  // Optional delegation model allowlist (fleet default, per-server override).
  // Resolved before any provider/tool is registered, so every write path and the
  // `model` parameter enum see the same policy.
  applyFleetAllowlist(servers, delegateOptions.allowedModels)
  const warnOnce = function (message) {
    if (ctx.logger !== undefined && typeof ctx.logger.warn === 'function') ctx.logger.warn('opencode-client: ' + message)
  }
  // "Present but unusable" must be audible: a dropped entry, a non-array or an
  // all-invalid list would otherwise turn a typo into "the policy is off", and
  // that is only visible at the next delegation.
  const fleetRaw = cfg.delegate !== null && typeof cfg.delegate === 'object' ? cfg.delegate.allowedModels : undefined
  // `allowedModels: []` is a deliberate "no fleet policy", not a typo.
  const fleetEmpty = Array.isArray(fleetRaw) && fleetRaw.length === 0
  if (fleetRaw !== undefined && !fleetEmpty) {
    for (const entry of parseAllowedModels(fleetRaw).invalid) {
      warnOnce('delegate.allowedModels: ignoring invalid entry ' + JSON.stringify(entry) + ' (expected "provider/model[#variant]")')
    }
    if (delegateOptions.allowedModels === undefined) {
      warnOnce('delegate.allowedModels is set but has no valid entry; delegation is unrestricted')
    }
  }
  const fleetActive = delegateOptions.allowedModels !== undefined
  for (const server of servers) {
    for (const entry of Array.isArray(server.allowedModelsInvalid) ? server.allowedModelsInvalid : []) {
      warnOnce('server ' + server.id + ': ignoring invalid allowedModels entry ' + JSON.stringify(entry) + ' (expected "provider/model[#variant]")')
    }
    if (server.allowedModelsOptOut === true) {
      // Only meaningful when there is a fleet list to opt out of.
      if (fleetActive) warnOnce('server ' + server.id + ' opts out of delegate.allowedModels (allowedModels: []); delegation models are unrestricted there')
    } else if (server.allowedModelsDeclared === true) {
      // `applyFleetAllowlist` runs first, so "inherited" is visible as the fleet
      // source; an all-invalid list is a typo, not an opt-out.
      if (server.allowedModelsSource === 'delegate.allowedModels') {
        warnOnce('server ' + server.id + ': allowedModels has no valid entry, so it inherits delegate.allowedModels')
      } else if (server.allowedModels === undefined) {
        warnOnce('server ' + server.id + ': allowedModels has no valid entry; delegation is unrestricted on it')
      }
    }
    if (hasModelAllowlist(server)) {
      if (ctx.logger !== undefined && typeof ctx.logger.info === 'function') {
        ctx.logger.info('opencode-client: model allowlist on ' + server.id + ' (' + (server.allowedModelsSource || 'allowedModels') + '): ' + describeAllowlist(server))
      }
    }
    // A default outside the list (or a `#*` written as a value) is a
    // configuration error, reported once here; the create/switch paths refuse it
    // with the same message at call time.
    if (server.model !== undefined) {
      const violation = modelViolation(server, server.model)
      if (violation !== undefined) warnOnce(violation)
    } else if (hasModelAllowlist(server)) {
      // dsh tool rows bind a provider (`opencode-<id>`) without a per-call model,
      // so an allowlist without a server default makes those rows refuse.
      warnOnce('server ' + server.id + ' has a model allowlist but no servers[].model default; provider-bound dsh subagent rows cannot pass model= and will refuse — set servers[].model if you use them')
    }
  }
  const routing = normalizeRouting(cfg.routing, servers.length)
  const activeRuns = new Map()
  // One process-local ledger for both delegation paths (see lib/ledger.js).
  const ledger = createLedger({ max: 200 })
  // Durable identity of the sessions this plugin creates by delegation: the
  // archive tool may only touch those. Kept out of session events and out of
  // the repository; the host storage domain owns the file (see
  // lib/delegation-registry.js). Optional: a profile without storage-domain
  // keeps an in-memory registry and reports that mode.
  const delegationRegistry = createDelegationRegistry({ max: 2000, logger: ctx.logger })
  let delegationRegistryAttached = false
  function attachDelegationRegistry() {
    if (delegationRegistryAttached) return
    const facility = typeof ctx.get === 'function' ? ctx.get('storageDomain') : undefined
    if (facility === undefined || facility === null || typeof facility.open !== 'function') return
    delegationRegistryAttached = true
    const opening = delegationRegistry.attachStorage(facility)
    // The caller owns the opened domain's lifecycle; drain and close it when
    // this plugin is disposed, like every other effect in apply().
    ctx.effect(function () {
      return function () {
        return opening.then(function () { return delegationRegistry.close() }).catch(function () {})
      }
    }, 'opencode-client: delegation registry storage')
  }
  // The storage stack is part of the shared dsh base, so it is normally already
  // mounted; the inject keeps a late-mounted facility working without blocking
  // plugin activation (the registry buffers writes until it is ready).
  attachDelegationRegistry()
  ctx.inject(['storageDomain'], function () { attachDelegationRegistry() })
  // Scope D: opt-in automatic archiving of completed delegations. Starting the
  // timer never blocks or awaits activation; every pass re-checks that the
  // registry is durable before issuing a request (an in-memory registry cannot
  // identify pre-restart delegations, so it stays paused). `ctx.effect` owns the
  // timer lifecycle, like the other services in this file.
  const autoArchive = createAutoArchiver({
    hours: delegateOptions.autoArchiveAfterHours,
    registry: delegationRegistry,
    servers: servers,
    logger: ctx.logger,
  })
  if (autoArchive.enabled) {
    autoArchive.start()
    ctx.effect(function () {
      return function () { autoArchive.dispose() }
    }, 'opencode-client: auto-archive sweep')
    if (ctx.logger !== undefined && typeof ctx.logger.info === 'function') {
      ctx.logger.info('opencode-client: auto-archive enabled — completed delegated sessions finished more than '
        + String(autoArchive.hours) + 'h ago are archived hourly (only while the delegation registry is durable; reversible, completed only)')
    }
  }
  const observation = createObservation({
    staleAfterMs: typeof cfg.staleAfterMs === 'number' && cfg.staleAfterMs > 0 ? cfg.staleAfterMs : undefined,
  })
  const dshTools = await loadDshTools()
  // The model-facing tools live behind `@deepseek-ai/dsh-tools`. If every anchor
  // misses, all 30 tools silently disappear; say so, with what was tried.
  if (dshTools === undefined && ctx.logger !== undefined && typeof ctx.logger.warn === 'function') {
    try {
      ctx.logger.warn('opencode-client: @deepseek-ai/dsh-tools was not found, so no opencode_* tools are registered. Tried: '
        + dshToolsAttempts.map(function (attempt) { return String(attempt.anchor) + ' (' + String(attempt.ok === true ? 'ok' : attempt.error) + ')' }).join(' | '))
    } catch (error) {}
  }

  let userQuestionsService
  ctx.inject(['userQuestions'], function (subCtx) {
    userQuestionsService = subCtx.userQuestions !== undefined ? subCtx.userQuestions : (typeof subCtx.get === 'function' ? subCtx.get('userQuestions') : undefined)
  })
  let approvalService
  ctx.inject(['approval'], function (subCtx) {
    approvalService = subCtx.approval !== undefined ? subCtx.approval : (typeof subCtx.get === 'function' ? subCtx.get('approval') : undefined)
  })

  const permissionLog = createPermissionLog({ limit: 20 })
  const interactions = createInteractions({
    permissionMode: permissionMode,
    permission: permission,
    questionPolicy: questionPolicy,
    activeRuns: activeRuns,
    getUserQuestions: function () { return userQuestionsService },
    getApproval: function () { return approvalService },
    markPending: function (server, sessionId, pending) { observation.markPending(server.id, sessionId, pending) },
    recordPermission: function (serverId, entry) { permissionLog.record(serverId, entry) },
  })
  const board = createBoard({ servers: servers, observation: observation })

  // Config write-back goes through dsh's config editor: it owns the profile patch,
  // validates, serializes with HMR and restarts this plugin so `apply` rebuilds the
  // server list. Never parse or rewrite cordis.patch.yml ourselves.
  function configEditor() {
    const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
    const entry = ctx.fiber !== undefined && ctx.fiber !== null ? ctx.fiber.entry : undefined
    if (editor === undefined || entry === undefined || typeof editor.edit !== 'function') return undefined
    return { editor: editor, entry: entry }
  }
  const configApi = {
    available: function () { return configEditor() !== undefined },
    add: function (server) {
      const handle = configEditor()
      if (handle === undefined) return Promise.resolve({ ok: false, error: '当前 profile 未挂载 config-editor，无法从界面保存' })
      return handle.editor.edit(handle.entry, function (current) {
        const list = Array.isArray(current.servers) ? current.servers : []
        const next = list.filter(function (item) { return item !== null && typeof item === 'object' && String(item.id) !== String(server.id) })
        next.push(server)
        return Object.assign({}, current, { servers: next })
      }).then(function () { return { ok: true } }, function (error) { return { ok: false, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) } })
    },
    // Rename / re-point / re-password an existing remote. Fields that are absent
    // stay untouched — above all `password`, which is never sent to the client:
    // POST /servers replaces the whole entry, so editing through it would drop
    // the password and the remote would come back as 401.
    update: function (id, fields) {
      const handle = configEditor()
      if (handle === undefined) return Promise.resolve({ ok: false, error: '当前 profile 未挂载 config-editor，无法从界面保存' })
      let found = false
      return handle.editor.edit(handle.entry, function (current) {
        const list = Array.isArray(current.servers) ? current.servers : []
        const next = list.map(function (item) {
          if (item === null || typeof item !== 'object' || String(item.id) !== String(id)) return item
          found = true
          const entry = Object.assign({}, item)
          if (fields.label !== undefined) {
            if (fields.label === '') delete entry.label
            else entry.label = fields.label
          }
          if (fields.url !== undefined) entry.url = fields.url
          if (fields.directory !== undefined) {
            if (fields.directory === '') delete entry.directory
            else entry.directory = fields.directory
          }
          if (fields.password !== undefined && fields.password !== '') entry.password = fields.password
          return entry
        })
        return found ? Object.assign({}, current, { servers: next }) : current
      }).then(function () {
        return found ? { ok: true } : { ok: false, error: '没有找到 id 为 ' + id + ' 的远端' }
      }, function (error) { return { ok: false, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) } })
    },
    remove: function (id) {
      const handle = configEditor()
      if (handle === undefined) return Promise.resolve({ ok: false, error: '当前 profile 未挂载 config-editor，无法从界面保存' })
      return handle.editor.edit(handle.entry, function (current) {
        const list = Array.isArray(current.servers) ? current.servers : []
        return Object.assign({}, current, { servers: list.filter(function (item) { return item === null || typeof item !== 'object' || String(item.id) !== String(id) }) })
      }).then(function () { return { ok: true } }, function (error) { return { ok: false, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) } })
    },
  }
  // Delegation model policy: the single read/write surface for the settings page
  // and `GET|POST /api/opencode-client/policy`. Writes go through the host config
  // editor (same as the server list), so the plugin reloads and `apply` rebuilds
  // the policy instead of mutating live state that a reload would immediately
  // contradict.
  const policyApi = {
    available: function () { return configEditor() !== undefined },
    read: function () { return describePolicy(servers, delegateOptions.allowedModels) },
    write: function (patch) {
      const handle = configEditor()
      if (handle === undefined) return Promise.resolve({ ok: false, error: '当前 profile 未挂载 config-editor，无法从界面保存' })
      const knownIds = servers.map(function (server) { return server.id })
      return handle.editor.edit(handle.entry, function (current) {
        const applied = applyPolicyPatch(current, patch, knownIds)
        if (applied.error !== undefined) throw new Error(applied.error)
        return applied.config
      }).then(function () { return { ok: true } }, function (error) {
        return { ok: false, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) }
      })
    },
  }
  const events = createEventStream({
    activeRuns: activeRuns,
    handlePermission: interactions.handlePermission,
    handleQuestion: interactions.handleQuestion,
    onEvent: function (server, event) { observation.observeEvent(server.id, event) },
  })
  // The validator assumes a schema dsh can represent; for unsupported schemas it
  // reports a bogus value error instead of throwing, so the gate must run first.
  // Both must come from the same host build: injecting the validator without
  // the gate would silently bring the nested-type-array false negative back.
  const assertJsonSchema = dshTools !== undefined
    && typeof dshTools.validateJsonSchemaValue === 'function'
    && typeof dshTools.assertSupportedJsonSchema === 'function'
    ? dshTools.assertSupportedJsonSchema
    : undefined
  // dsh's own JSON-schema validator is the real contract (`const`,
  // `additionalProperties`, `oneOf`, …); pass it through when the host exposes it.
  const validateJsonSchema = assertJsonSchema !== undefined ? dshTools.validateJsonSchemaValue : undefined

  // The About block's data: this package's own version and repository, plus
  // whether the Host itself can update this installation (pluginManager lists
  // `update: 'registry' | 'git'`; a path link has none).
  const about = createAbout({
    manager: function () { return typeof ctx.get === 'function' ? ctx.get('pluginManager') : undefined },
  })

  ctx.effect(function () {
    const disposers = []
    for (const route of withInvalidBody(createRoutes({ servers: servers, observation: observation, board: board, config: configApi, policy: policyApi, normalizeServers: normalizeServerList, about: about, permissions: permissionLog, delegations: ledger, autoArchive: autoArchive }))) {
      // One conflicting route must not unregister every other route.
      try {
        const registered = ctx.connection.fetch.register(route)
        if (typeof registered === 'function') disposers.push(registered)
      } catch (error) {
        if (ctx.logger !== undefined && typeof ctx.logger.warn === 'function') {
          ctx.logger.warn('opencode-client: route ' + route.path + ' not registered: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error))
        }
      }
    }
    return function () {
      for (const dispose of disposers) { try { dispose() } catch {} }
    }
  }, 'opencode-client: HTTP routes')

  ctx.effect(function () {
    const disposers = servers.map(function (server) { return events.subscribeEvents(server) })
    return function () {
      for (const dispose of disposers) { try { dispose() } catch {} }
    }
  }, 'opencode-client: SSE subscriptions')

  // Kept for the tools layer: `opencode_delegate` starts a managed subagent
  // activation through this service (the same seam dsh-tool-subagent uses), and
  // the service may appear after the tools block, so pass a getter. Resolve it
  // live on every call (a cached reference goes stale across HMR/reloads); the
  // injected one is only the fallback where `ctx.get` is unavailable.
  let injectedSubagents
  const getSubagentsService = function () {
    if (typeof ctx.get === 'function') {
      try {
        const live = ctx.get('subagents')
        if (live !== undefined && live !== null) return live
      } catch (error) {}
    }
    return injectedSubagents
  }
  ctx.inject(['subagents'], function (subCtx) {
    const subagents = subCtx.subagents !== undefined ? subCtx.subagents : (typeof subCtx.get === 'function' ? subCtx.get('subagents') : undefined)
    injectedSubagents = subagents
    if (subagents === undefined || typeof subagents.registerProvider !== 'function') return
    const providerOptions = {
      pathMap: pathMap,
      watchInteractions: interactions.watchInteractions,
      activeRuns: activeRuns,
      subscribeIdle: events.subscribeIdle,
      ledger: ledger,
      delegationRegistry: delegationRegistry,
      validateJsonSchema: validateJsonSchema,
      assertJsonSchema: assertJsonSchema,
      // Provenance line in the completion notice (server + session + web link);
      // external children have no clickable row in the dsh subagent list.
      sessionLink: cfg.sessionLink !== false,
      // Local half of the completion read-marker: a completed async delegation is
      // removed from the board's unread list immediately, not only after the next
      // fetched listing reports `time.viewed`.
      observation: observation,
      // `delegate.waitMs` (0 = no deadline) for every awaited turn this provider
      // starts; the remote turn is no longer interrupted when the wait expires.
      waitMs: delegateOptions.waitMs,
    }
    for (const server of servers) {
      try {
        subagents.registerProvider(createProvider(server, providerOptions))
      } catch (error) {
        if (ctx.logger !== undefined && typeof ctx.logger.warn === 'function') ctx.logger.warn('opencode-client: cannot register provider opencode-' + server.id + ': ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error))
      }
    }
    if (routing.enabled && servers.length > 0) {
      try {
        subagents.registerProvider(createRoutedProvider(servers, Object.assign({}, providerOptions, {
          routing: routing,
          mapCwd: function (server, cwd) { return mapDirectory(pathMap, server, cwd) },
          logger: ctx.logger,
        })))
        if (ctx.logger !== undefined && typeof ctx.logger.info === 'function') {
          ctx.logger.info('opencode-client: routed provider ' + routing.providerName + ' over ' + servers.map(function (server) { return server.id }).join(' → ') + ' (policies: ' + routing.policies.join(', ') + ')')
        }
      } catch (error) {
        if (ctx.logger !== undefined && typeof ctx.logger.warn === 'function') ctx.logger.warn('opencode-client: cannot register routed provider ' + routing.providerName + ': ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error))
      }
    }
  })

  if (dshTools !== undefined) {
    ctx.inject(['tools'], function (subCtx) {
      const tools = subCtx.tools !== undefined ? subCtx.tools : (typeof subCtx.get === 'function' ? subCtx.get('tools') : undefined)
      if (tools === undefined || typeof tools.register !== 'function' || servers[0] === undefined) return
      registerTools({
        board: board,
        collectStats: collectStats,
        toolsService: tools,
        dshTools: dshTools,
        servers: servers,
        collectSessionRows: collectSessionRows,
        readMessages: readMessages,
        collectAgents: collectAgents,
        collectSessionInfo: collectSessionInfo,
        collectSessionContext: collectSessionContext,
        collectModels: collectModels,
        collectCommands: collectCommands,
        collectSkills: collectSkills,
        collectReferences: collectReferences,
        runCommand: runCommand,
        collectSessionSearch: collectSessionSearch,
        collectMcpStatus: collectMcpStatus,
        getSubagents: getSubagentsService,
        waitMs: delegateOptions.waitMs,
        abortSession: abortSession,
        runShell: runShell,
        gitStatus: gitStatus,
        gitDiff: gitDiff,
        readRemoteFile: readRemoteFile,
        findFiles: findFiles,
        findText: findText,
        forkSession: forkSession,
        summarize: summarize,
        initSession: initSession,
        sessionChildren: sessionChildren,
        delegations: ledger,
        delegationRegistry: delegationRegistry,
        autoArchive: autoArchive,
        logger: ctx.logger,
        effect: function (fn, label) { return ctx.effect(fn, label) },
      })
    })
  }

  const line = 'opencode-client: ' + String(servers.length) + ' server(s): ' + servers.map(function (server) { return server.id }).join(', ')
  if (ctx.logger !== undefined && typeof ctx.logger.info === 'function') ctx.logger.info(line)
  else console.log(line)
}

/**
 * Shared per-call server selection for the model-facing tools.
 *
 * The delegation tool has always refused to guess: an unknown `server=` is an
 * error, and with several remotes configured an omitted `server=` is an error
 * too (silently delegating to the first machine would hide a wrong-server
 * mistake). The other tools used to fall back to the first configured server,
 * so a typo in `server=` quietly ran against the wrong machine. This module is
 * that same policy, shared by every tool.
 */

/** Configured ids for an error message; `(none)` keeps "configured: " legible. */
export function serverIds(servers) {
  return servers.length === 0 ? '(none)' : servers.map(function (server) { return server.id }).join(', ')
}

/**
 * One server out, or null when no server can be picked.
 *
 * - explicit id: the matching server, or `null` (never a fallback)
 * - omitted: the only configured server, `undefined` when several are configured
 *   (the caller turns that into an explicit "server is required" error), `null`
 *   when none is configured
 */
export function selectServer(servers, rawId) {
  if (typeof rawId === 'string' && rawId !== '') {
    return servers.find(function (server) { return server.id === rawId }) || null
  }
  if (servers.length > 1) return undefined
  return servers[0] === undefined ? null : servers[0]
}

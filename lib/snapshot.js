/**
 * Invalidate a server's cached session listings.
 *
 * The caches (`server.snapshot` for the 2.2.1 include-archived listing, 10 s;
 * `server.visibleSnapshot` for the board's `archived:false` default view, 10 s)
 * predate every create/delete path, so both have to be dropped whenever
 * membership changes. The monotonic epoch stops a listing that was already in
 * flight from caching the stale value again when it resolves; `collectServer`
 * only caches when the epoch did not move.
 */
export function invalidateSnapshot(server) {
  if (server === null || typeof server !== 'object') return
  server.snapshot = undefined
  server.visibleSnapshot = undefined
  server.snapshotEpoch = (typeof server.snapshotEpoch === 'number' ? server.snapshotEpoch : 0) + 1
}

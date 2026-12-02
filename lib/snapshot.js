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

/**
 * Drop the caches that describe the **archived** partition of one server.
 *
 * Moving a session across the archive boundary changes three separate cached
 * facts, none of which the visible-listing snapshots cover:
 * - `server.archivedCache` — the archive **count** behind `/usage`/insights
 *   (TTL 300 s: without this, the dashboard keeps the old count for minutes);
 * - `server.archivedScanAt/Ids` — the board's truncated-listing correction scan
 *   (60 s throttle: a restore would otherwise stay invisible for up to a
 *   minute on a >1500-session fleet, and a newly archived row keeps its board
 *   observation row).
 *
 * Kept separate from {@link invalidateSnapshot} on purpose: every create /
 * delete / seen path calls the snapshot invalidator, but only an archive
 * transition (ours or one observed on the event stream) needs these dropped.
 */
export function invalidateArchiveCaches(server) {
  if (server === null || typeof server !== 'object') return
  server.archivedCache = undefined
  server.archivedScanAt = undefined
  server.archivedScanIds = undefined
}

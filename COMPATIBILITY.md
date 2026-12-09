# Compatibility

This plugin follows **independent semantic versioning** (it does not mirror the dsh release train)
and **is published to npm**; `dsh plugin --profile web add dsh-opencode-client` is the primary
channel, while a local checkout or an explicit git spec stays supported as the development channel.
The upstream base a release is written against is declared in `package.json`
(`opencode.client` / `opencode.server`) instead of the version number, and the release gate keeps
`opencode.client` equal to the pinned `@opencode/client` dependency.
**2.3.2 (2026-12-02)**: feedback channels (GitHub Discussions, an in-app copy-diagnostics block,
per-server report links) and npm `bugs` / `homepage`.
**2.3.1 (2026-12-02)**: configurable awaited-turn budget (`delegate.waitMs`; `0` = no deadline) and
a timed-out wait no longer interrupts the remote turn; `package.json` declares `opencode.client` /
`opencode.server` for the upstream build each release targets.
**2.3.0**: **scope A board paging + scope B/C reversible archiving + scope D opt-in
auto-archive + scope E settings-page upgrade-check removal.**
New tool `opencode_session_archive` (tool count 29 → 30): `action=list` shows at most 50 sessions
this plugin created by delegation (server/session/title/createdAt/stopReason/archive state, never
message bodies), `action=archive|unarchive` hides/restores one through `PATCH /session/{id}`
`{archived:true|false}` (OpenCode ≥ 2.4; the installed `@opencode/client@2.4.2` forwards the field).
This is the only new remote write: it is reversible, changes no message/history, and **deleting a
session is out of scope**. Eligibility is not guessed: it comes from a new minimal durable
delegation registry persisted through the host's `ctx.storageDomain` (fields: serverId, sessionId,
createdAt, stopReason, settledAt, archivedAt — no prompts, message bodies or credentials; bounded at
2000 **live** rows with oldest-first eviction, while archived/handled rows (tombstones, the only
evidence that lets `unarchive` accept a session again) keep their own bound of 5000 and are evicted
oldest-first only beyond it; fail-open on storage errors). A row stored with `stopReason:null` whose
`createdAt` is older than 24 h was written by a process that died before settling: it is loaded as
`aborted (stale)` (settled at its creation time, flagged `stale`), so it converges instead of
reading `running` forever — the sweep only touches completed rows, and a manual archive no longer
needs `force=true` for it when the live state is readable and idle. Because a stale row is exactly
where the ledger cannot vouch for "not running", a failed liveness read refuses the archive and
requires the explicit `force=true` (a possibly-active session is never hidden silently). A session the user created by hand is
refused with the reason and **no request is sent**. A profile that does not mount `storage-domain`
keeps the registry in memory and the list states that mode (sessions delegated before a restart are
unknown rather than assumed delegated); `ctx.storageDomain` is assumed to have a **single writer per
domain** (one profile, one dsh process) — the registry is not a multi-process coordination medium.
The default listing filter is **caller-scoped**: measured on OpenCode 2.4.2, omitting `archived`
returns archived sessions too, so only the default-visible readers (`/board`, `opencode_board`,
`/list`, `opencode_sessions` default view, warm-up) pass `archived: false`, while `/usage`
(`collectCostByDirectory`), insights and `/insights/skills` keep the 2.2.1 request shape
(`archived` omitted) so archived sessions still reconcile with the server-side stats. The two
listings use separate 10 s snapshots/single-flight slots. A 2.0–2.3 server or a strict validating
proxy that answers 400/422 to the unknown query parameter is retried once **without** the flag and
the negative capability is cached per server (TTL 10 min); that server's default view then falls
back to the 2.2.1 listing (archived included) and is labelled `archivedFilter: 'unsupported'` on
`/board`, `/list`, `opencode_board` (sessions line) and `opencode_sessions`. The same cached
capability covers the `archived: true` requests (archive count and archive-state partitions):
after the stripped retry proves the parameter unsupported, those requests fail fast without a new
400, the count degrades to `supported:false`, and `opencode_session_archive action=list` reports
`archived=unknown` for sessions without an explicit `time.archived` (never `active` — the
unfiltered fallback cannot distinguish the partitions) with a note explaining why. A normal 2.4
server keeps serving both partitions and real active/archived states. No new host route. The paging
change itself is scope A: the board aggregates up to `SESSION_MAX_SESSIONS` 1500 rows (three requests
when every page is a full 500 rows, at most 12 requests) and exposes `truncated`/`sessionLimit`;
a short page carrying a non-empty cursor is probed once because a 2.4.x build/proxy may clamp
`limit=500`, and a phantom cursor is remembered per server for 10 minutes, while `opencode_sessions`
is **natural paging** (default `limit` 50, cap 200, the server's own cursor continues right after the
last printed row); the archive filter above does not change either paging semantic. Archiving is a **visibility** feature for the default views
only: `opencode_search` and `opencode_children`/`sessionChildren` still return archived sessions (by
design — the ids stay reachable), and the archive tool's `action=list` shows their state. Manual
`opencode_session_archive action=archive` now refuses a
delegation whose `stopReason` is empty (the run is still in progress) and requires the explicit
`force=true` opt-in — a running session must not be hidden from the board. A settled delegation is
also refused by default when the live state says the remote is still busy (a fresh board
observation row, else one `session.get` read where `time.busy > time.idle`); if no live state can
be read (older server or a transient transport error) the ledger `stopReason` alone decides, as
documented in the tool description. A confirmed archive/unarchive calls `invalidateSnapshot` and
`invalidateArchiveCaches`, so both the default-visible and include-archived listings are dropped
(plus the 300 s archive count and the 60 s truncated-board correction scan) and the board reflects
the move immediately instead of serving up to 10 s / 300 s of stale membership. OpenCode 2.4.2's
`session.archived`/`session.unarchived` stream events are recognised the same way, so a move made
by another client flips this board immediately too. `session.get` 404 after the PATCH
only writes `archiveHandledAt` (never `archivedAt`), and an unconfirmed read writes no permanent
marker (retry bookkeeping for the sweep's `markArchiveFailure` policy, host log line).
**Scope D — opt-in automatic archiving**: `delegate.autoArchiveAfterHours` (number, **default `0` =
off**; it must be a YAML number — a quoted `"72"` falls back to `0`; `72` = completed delegations are
archived three days after they finished; sub-minute positive values also fall back to `0`). The timer
runs a first pass about 2 minutes after activation (so profiles that reload more often than the hourly
interval still sweep), then at most once an hour; it is unref'd, cleaned up through `ctx.effect`, and
`dispose` stops an in-flight pass between rows. It touches **only `completed` delegations** proven by
the durable registry, never `error`/`aborted`/`running` rows, never a session already archived, and
never re-archives one the user restored manually under scope D (`archiveHandledAt` is a new optional
registry field, never cleared by unarchive). Before writing it re-reads the session: a vanished
session is only retired (`archiveHandledAt`, never `archivedAt`), and a session whose
`time.updated`/`time.idle` is more than a minute later than the recorded `settledAt` (i.e. the user
continued it after the delegation finished) is deferred — an independent `activityDeferredAt` skip
marker is written (not `archivedAt`/`archiveHandledAt`), the row is left out of the candidate list so
it does not consume the 50-per-pass quota, and it is re-checked once a day. `archivedAt` is only
written after a `session.get` confirms `time.archived`. It is **reversible** (same
`PATCH /session/{id} {archived:true}` as the tool; nothing is deleted and no message/history is
modified), capped at 50 attempts per pass, pauses a whole server for a 1h cooldown on server-wide
failures (missing archive endpoint 401/403/405/501, PATCH 404 while the session exists, PATCH accepted
but not confirmed) instead of poisoning rows; **every definitive probe answer** (401/403 wrong
password, a real v1 build, an HTML/SPA page, a non-JSON body, a missing password) arrives as
status-less `opencode.v1_unsupported` and pauses the server the same way instead of charging every
row, retries row-level 5xx/network failures with exponential
backoff (1h→24h), and is paused when the profile has no durable registry (`storage-domain`
missing/opened in memory) because pre-restart delegations cannot be identified. Last-pass status is
exposed on `/board` (`autoArchive`, always present with `enabled:false` when off) and logged; no new
host route or tool. **Production note**: builds from before the `activityDeferredAt` fix (i.e. the
2.3.0 review branch before this change) let deferred rows occupy the per-pass quota; do not enable
`autoArchiveAfterHours` in production on such a build. The option stays experimental and off by
default; automatic archiving only covers **completed delegations this plugin created after this
version** (the durable registry does not exist in ≤ 2.2.1, so older sessions are never auto-archived
— nothing is guessed). **Scope E — the UI's own upgrade check is removed**: the settings About
block is static identity only, and version updates go through the Host's plugin manager; the
`/about` and `/upgrade` routes are kept with an unchanged request/response shape for external
scripts but are **deprecated**, with removal planned for `3.0.0`.

**Scope D upgrade/rollback notes**: the new registry fields (`archiveHandledAt`,
`activityDeferredAt`, `lastArchiveAttemptAt`, `archiveFailures`, `lastArchiveError`, and the
audit-fix additions `stale`) are *additive and optional*, so a
domain written by this build stays readable by the scope-B/C build (zod strips unknown fields) and the
domain version stays `1` — bumping it would make a rollback fall back to a memory registry. The
per-record write model is "newest writer wins": if a rolled-back build rewrites a row it drops the
newer fields it does not know (retry bookkeeping / the `stale` flag), but the orphan correction is
already durable in `stopReason: 'aborted'` + `settledAt`, so the old build reads that row as
`aborted` (just without the `(stale)` suffix) — never as `running` again. Only a rollback that
overwrites the row while it is still `stopReason:null` would lose the classification. One
one-time migration limit: a session the user manually unarchived *before* upgrading has
`archivedAt: null` and no `archiveHandledAt`, so the sweep cannot tell it apart from a never-archived
session and may auto-archive it once after the upgrade; the user can unarchive it again, after which
it is respected. Row-level state written by earlier scope-B/C builds is loaded with the retry fields
defaulted (`archiveFailures: 0`), and a row that was already archived before scope D counts as
handled.

**2.2.0 (unreleased)**: **thin, read-only additions.** New tool `opencode_session_context`
(read-only model-context summary from `/api/session/{id}/context`, **requires OpenCode ≥ 2.4** — a
probed 2.0–2.3 server gets a "requires OpenCode >= 2.4" hint instead of a bare 404): message counts
by type, per-step token sums (cached context repeats, so they over-count), an approximate current
window from the last assistant step, cost, time range and the newest few ids; message text and tool
output are never returned, and a non-array payload is an explicit shape error (never a silent empty
context). `opencode_prompt`'s fire-and-forget result now carries the `SessionInboxUser` id it
appended (`inboxId=…`, plus `delivery` only when the server echoes it — the default is never invented) so
`opencode_inbox` can manage that message while it is still unconsumed, without listing the inbox
first; `wait=true` is unchanged and returns no inbox id. No new host route, no new remote
write; tool count 28 → 29 (`@opencode/client` declared errors also keep `opencodeName` — only tagged
SDK errors, not JS/DOM names — and `status` when available, which is what makes the context tool's
404 mapping explicit; HTTP status is not repeated in the message).

**Current release: `2.3.0`** (2026-12-02, annotated tag `v2.3.0`): **pagination + reversible archiving.**
Scope A adds a bounded board aggregate (up to three 500-row pages, ~1500 sessions) with
`truncated`/`sessionLimit`, while `opencode_sessions` uses natural paging (default 50, cap 200, server
cursor). Short pages followed by a non-empty cursor are probed once so a server that clamps the page
size is not silently truncated. Scope B adds `opencode_session_archive` (list/archive/unarchive): the
only new remote write is a reversible `PATCH /session/{id} {archived}` and only for sessions recorded
in the plugin's own delegation ledger; running/stale rows need `force`, and nothing is deleted. Scope C
persists that ledger through the host `ctx.storageDomain` (fail-open to memory), keeping completed runs
(`live` + tombstone capacity) across restarts. Scope D adds opt-in `delegate.autoArchiveAfterHours`
(default `0` = off; experimental): an hourly sweep archives completed delegated runs past the
threshold, only when the ledger is durable, with backoff/server cooldown and no re-archive after a
manual unarchive. Scope E removes the settings-page self upgrade check: updates come from the host
plugin manager, `/about` and `/upgrade` stay with the same shapes but are deprecated (planned for
3.0.0). Default views now pass `archived:false` (archived sessions leave the board/list); usage,
insights and skills keep including archived sessions so their numbers still match OpenCode stats.
Old servers that reject the query fall back once and are marked `archivedFilter:'unsupported'`.
`2.2.1` hardened auto-seen completion.

**2.2.1** (2026-12-02, annotated tag `v2.2.1`): **auto-seen completion hardening.**
The idle watermark used for the remote read marker is now frozen when the wait selects this turn's
idle (later completion events cannot replace it), the first assistant read is bounded to that turn
(`notAfter`), and failure events newer than the selected watermark are ignored. A selected wait arms a
deadline timer so a hung read still settles as `timeout` at the caller's deadline. Finish handling is a
whitelist: only `stop`/`tool-calls` count as completed (with `rawFinish` aliases normalized);
`safety`/`content-filter` map to refusal, `unknown`/missing finish to error, and `finish:'unreadable'`
marks a failed assistant read — none of these are auto-marked read. Local `observation.markSeen` now
honours the same watermark (including the `/seen` route), so clicking an older row cannot clear a newer
turn's local unread; a known narrow race remains when `run.finished` arrives before the listing advances
`idleAt`. `2.2.0` added the read-only context tool and inbox id.

**2.2.0** (2026-12-01, annotated tag `v2.2.0`): **thin, read-only additions.** New
tool `opencode_session_context` summarizes a session's context without returning message bodies
(message counts by type, token totals as per-message consumption with a `window:` line for the last
assistant's input+cache.read, cost, time span, newest message ids). `opencode_prompt` with
`delivery=steer|queue` and `wait=false` now returns the server's `inboxId` so a follow-up
`opencode_inbox(action=steer|queue|cancel, id=…)` needs no list round-trip; `wait=true` is unchanged.
The SDK transport now preserves the declared error name (`SessionNotFoundError`, `UnauthorizedError`,
…) for diagnostics and extracts HTTP status from `cause.status`, so 404/401 tool messages are specific;
ledger `errorName` may therefore show the declared SDK name instead of `OpenCodeError`, while `code`
classification is unchanged. `session.context` requires OpenCode >= 2.4 and is gated before any request.
Tool count is 29. No remote write operations are added; revert/worktree/change-approval remain deferred
(see TODO §1.4). `2.1.2` added delegated/wait completion auto-seen.

**2.1.2** (2026-12-01, annotated tag `v2.1.2`): **delegated/waiting runs are
auto-marked read.** When a run that dsh consumed finishes with `completed`, the plugin now pushes the
remote read marker (`session.view`) with the idle watermark captured for that turn, so delegated and
`wait=true` results no longer pile up in "finished, not looked at". Only `completed` is marked:
`error` / `aborted` / `max-tokens` / `refusal` stay unread on purpose. The marker pushes the observed
watermark and never re-reads the session, so a newer turn started after the wait lock is released keeps
its own unread state (OpenCode's `session.view` is monotonic: `idle > time.idle` or an already-read
watermark is a no-op, otherwise `viewed = max(idle, viewed)`, which is why a wall clock like
`Date.now()` is silently ignored). Configure per server with `autoSeenDelegations: false` to keep all
runs unread; re-adding a server resets it to the default. The delegation chip and ledger rows are
unchanged. `2.1.1` was the P3 robustness batch.

**2.1.1** (2026-12-01, annotated tag `v2.1.1`): **P3 robustness batch.** Eleven
correctness fixes: HTTP `/seen` now rejects unknown ids / omitted ids with several servers (no silent
first-server fallback); `opencode_board` filtering also scopes the counts/health; the delegation tool
reuses the shared server resolver; the awaited-turn lock now covers `prepareTurn`'s remote agent/model
writes; completion waits use a remote-to-remote baseline and drop stale/late completion events (poll
fallback); single-flight collection merges per-caller signals; `prepareTurn` is atomic (agent→model,
rollback on failure); the board reserves the delegation-ledger height so data landing no longer shifts
the page; the same session rejects a second concurrent run (`opencode.session_busy`) instead of
double-billing; secondary board requests surface failure + retry; SSE `parseFailures` is a sliding
window exposed in `/board`. Also fixed: `schedulerSoon` retries during an in-flight run were silently
dropped. `2.1.0` trimmed the host HTTP surface and moved transport to `@opencode/client`.

**2.1.0** (2026-12-01, annotated tag `v2.1.0`): **HTTP surface trim + SDK-first
transport.** The plugin's own host HTTP surface is down to **15 routes** (14 used by the bundled UI at
the time, plus `/list`; 2.3.0 removed the `/about` and `/upgrade` UI callers, so the bundled UI now
calls 12): 28 tool-mirror routes were removed (tool capabilities stay available through the tool layer and
`@opencode/client`; `/list` remains under the 1.x promise until 3.0.0). Transport now goes through the
official `@opencode/client@2.4.2` wherever it can: version probe uses `server.info()` (with
`redirect:'manual'`, parse-first and an 8 MiB streaming cap), usage uses
`experimental.session.stats`, active sessions/live events use `session.active()` /
`event.subscribe()` (the plugin keeps its own supervisor: reconnect/backoff/give-up, frame guard,
idle/connect watchdogs, events ring), and per-session permission/form fallbacks use the SDK methods.
Remaining hand-written HTTP is diagnostic only: the v1 `/global/health` fallback, a parse-first
`opencodeValue` fallback for old permission/form builds, and the e2e script's `/config/providers`.
Tool count stays 28; the ledger/board behavior is unchanged. `2.0.0` removed the blocking delegation
tool and route.

**2.0.0** (2026-12-01, annotated tag `v2.0.0`): **blocking delegation removed.**
The `opencode_subagent` tool and `POST /api/opencode-client/delegate` are gone; the async path
(`opencode_delegate`, `opencode_prompt(wait=true)`) is the only delegation entry point. Tool count is
28. Migration: one-shot launches use `opencode_delegate`; same-turn continuation uses
`opencode_prompt(session=…, wait=true)`; attachments are unsupported on the async path, so put files in
the remote workspace. `1.5.0` remains the last 1.x release that still ships the blocking tool.

**1.5.0** (2026-12-01, annotated tag `v1.5.0`): **inbox/steer-queue and the 1.5.0
cleanup batch.** `opencode_prompt` accepts `delivery: steer|queue` (server default steer) and the new
`opencode_inbox` tool lists/changes/drops pending inbox items via the native
`session.inbox.{list,update,cancel}` endpoints; both require **OpenCode ≥ 2.4**, and a probed 2.0–2.3
server answers an actionable version hint instead of a bare 404 (a failed probe is never reported as an
old version). Cleanup: `opencode_share` / `opencode_tools` were removed (no v2 endpoint; host routes keep
an explicit error), tool count 31 → 29; the client bundle releases its scheduler timer / visibility
listener / injected styles through the fiber disposer returned by `apply()`; duplicate insight skeletons
were removed; an aborted skills scan no longer clears its loading state; README UI sections and the
blocking-vs-async decision record were aligned.

**1.4.2** (2026-12-01, annotated tag `v1.4.2`): **tool contract, session hardening
and board provenance.** The tool layer no longer guesses a remote: `server=` on the 16 single-target
tools shares one resolver (`lib/server-select.js`) where an unknown id is an error and an omitted id is
only valid with a single configured remote; fan-out tools reject unknown ids, and 20 mandatory parameters
are declared `required` in the schema. Session/route hardening: forms whose run has no dsh agent stay
pending and surface on the board, completion waits bind to the current turn (a failed baseline read no
longer settles on the previous idle; one awaited turn per session), abort marks are written only for
confirmed interrupts and expire, agent/model switch failures reject instead of silently prompting with
the old config, malformed JSON bodies answer 400, and `/usage`/`/board` abort their remote work when the
request goes away. Client: the board badges dsh-delegated sessions and renders the in-memory delegation
ledger (latest 5, expandable, remote filter, process-local). P3 cleanup: the v1 `/global/health` fallback
requires an explicit 1.x version and has its own 2 s budget, `/sse/retry` conflicts carry machine codes,
the transient probe TTL aligns with the board refresh, and the agents test no longer races on a port.

**1.4.1** (2026-12-01, annotated tag `v1.4.1`): **async delegation parity and the
start of the blocking entry points' sunset.** `opencode_delegate` now accepts `schema=` / `agent=` /
`model=` / `title=` — an object-root JSON schema is prechecked before a session is created, the validated
result arrives as `Structured result:` in the dsh completion notice, and the explicit remote selection
rides the activation spec as `opencodeSelection` (older hosts fall back to the server default instead of
failing). The blocking `opencode_subagent` tool and `POST /api/opencode-client/delegate` are
**deprecated**: responses carry RFC 9745 `Deprecation` and RFC 8594 `Sunset` headers, and they are
removed in 2.0.0. Client robustness: board/settings requests now render failure + retry instead of an
endless skeleton, board dedupe ignores the per-poll clock fields, and ledger rows show the recorded
model. The update check reads npm `dist-tags.latest` (GitHub Releases were missed for 1.2.1/1.3.0) and
the tag-driven publish workflow creates the matching GitHub Release. `1.4.0` introduced the
**delegation ledger** — both delegation paths (native `opencode-<id>` provider and `opencode_subagent`)
record one bounded in-memory row per run (server, task, duration, status, tokens/cost, failure reason,
parent), readable through `GET /api/opencode-client/delegations`, the read-only `opencode_delegations`
tool and the settings card; failed remote runs surface `error.name`/`code`/`data` instead of one
generic line, and the provider advertises `outputSchema: true`.
`1.3.1` was transport hardening — an `https://`
server is now reached over TLS instead of being silently downgraded to plaintext port 80, raw HTTP
requests get an absolute deadline and a response-size ceiling, a response that dies after its headers
rejects instead of hanging, and SSE framing tolerates CRLF/CR line endings with a 16 MiB parse-buffer
cap (aligned with the OpenCode client) that drops an oversized frame instead of the stream. `1.3.0` adds `opencode_delegate`, which
starts a remote OpenCode session as a native dsh subagent through `ctx.subagents.startActivation` —
per-call `server` selection (one tool for any number of remotes, no routing and no per-server tool
rows), dsh-owned completion notice / idle wake-up, and one-shot semantics (continue the remote session
later with `opencode_prompt(session=)`). `1.2.1` reworked the SSE health model: the event stream's **current** state (`connecting | open | reconnecting | failed`) plus the last error,
instead of a permanent lifetime reconnect badge — a 200 that dies young is a failure, transient probe
failures back off instead of being cached as "v1", connect/heartbeat watchdogs detect black-holed and
half-open streams, and manual retry is de-duplicated. Delegated sessions are titled from the task
(`dsh delegate: <excerpt>`; an explicit `title=` is normalized and bounded), and the native provider
keeps its ` @server` routing suffix when a title has to be clipped. Release channel: `1.2.0` made npm
the primary install channel end to end — `1.1.3` added `publishConfig` and the `prepublishOnly` gate,
`1.1.4` moved publishing to trusted publishing (OIDC) so tarballs carry provenance, and `1.2.0`
aligned the docs with that channel and sanitized the repository. `1.1.2` remains the observe-page
baseline: one card system across the observe page and settings, editable
remotes in the manager UI (label / url / password, the stored password is never echoed back), and
permission-request diagnostics (`/board` `permissions` + board chip). It also fixes the settings
section blanking out and the `promptFailureMessage` ReferenceError. Folds in `1.1.1` (progressive
fill, one scheduler, placeholders, SWR + warm-up), `1.1.0` and the `1.0.2` insights layout.
Release line: `0.2.0` first read OpenCode 2, `0.7.1`
completed v2 end to end ([PR #5](https://github.com/yhuan416/dsh-opencode-client/pull/5)),
`0.7.2` fixed the manifest/exports and added the CI gates. `1.0.0` removes v1, pins
`@opencode/client@2.4.2`, and includes the untagged 0.8.0/0.9.0 observation changes. `1.1.0` adds
the plugin's own version/update check and the question/board fixes; `1.1.1` is the observe-page
performance pass (progressive fill, one scheduler, placeholders, SWR + warm-up); `1.1.2` unifies the
card surfaces, makes remotes editable and adds permission-request diagnostics.

The blocking `opencode_subagent` tool and `POST /api/opencode-client/delegate` were deprecated in
1.4.1 (with `Deprecation` / `Sunset` headers) and **removed in 2.0.0**; 1.x releases (through 1.5.0)
remain available on npm for callers that still need them.

## dsh compatibility

Declared in `package.json`:

```json
"engines": { "node": ">=22", "dsh": ">=0.2.1-rc.2" }
```

- **Verified against**: dsh `0.2.2-rc.5` (current runtime, including a live `opencode_delegate` round-trip
  on a real OpenCode 2 server), with `0.2.1-rc.2` still exercised by the offline suite — but its
  `startActivation` path there is a mock runtime, so the live round-trip above is the evidence for the
  delegate tool. `opencodeSelection` (remote `agent`/`model`/`title`) relies on dsh forwarding unknown
  `startActivation` spec fields verbatim to `provider.start()` — verified in `0.2.2-rc.5` source, not a
  documented contract. On a host that strips them the selection degrades to the server defaults; the
  tool itself keeps working.
- **Minimum declared**: `0.2.1-rc.2`. dsh 0.1.x is **not supported** (untested).
- The range has no upper bound because the seam surface below has been stable across 0.2.x;
  if a future dsh breaks it, the plugin manager's version-exemption mechanism is the escape hatch.
- **How it is enforced**: `plugin_manager` refuses to install or activate a package whose
  `engines.dsh` (or, when absent, whose dsh peer ranges) do not admit the running version. The base
  loader only reads the fields declaratively, so this is a management-surface gate, not a runtime check.

dsh integration points used. The server-side rows are load-required: a host missing one of the
`ctx.*` services / slot APIs will not activate the plugin. The two **subagent activation seams**
(`startActivation`, `getProvider`) are *capability* seams: without them the plugin still loads, and
only `opencode_delegate` reports an explicit error (the provider rows, board and other tools keep
working).

| Seam | Used for |
|---|---|
| `dsh.manifestVersion: 1`, `dsh.bundle.patch` | profile bundle insertion |
| `dsh.client.platform: "web"`, exports `./client` | plugin page section in the Web UI |
| exports `./locale/*.json`, `./icon` | Plugin Manager reads `meta.title` / `meta.description` and renders the icon without activating the plugin |
| `dsh.client.inject` (`dsh-client-ui-chat`, `-conversation`, `-sidebar`, `-sidebar-right`, `-plugin-manager`) | activation order for the slots and client services below |
| `ctx.slots.inject` / `ctx.slots.register` on `main`, `sidebar.panellist`, `shell.overlay`, `plugins.detail.section` | board page, rail icon + badge, toasts, settings section |
| `pluginNavigation.openBundle(owner)` | the settings pill that jumps to this plugin's config page |
| `ctx.configEditor.edit(entry, fn)` | writing the `servers` list back to the profile row |
| host `apply(ctx, config)`, `ctx.effect`, `ctx.inject`, `ctx.logger` | plugin lifecycle |
| `ctx.connection.fetch.register(route)` | `/api/opencode-client/*` routes |
| `ctx.tools.register(defineTool(...))` (from `@deepseek-ai/dsh-tools`) | model-facing tools |
| `ctx.subagents.registerProvider(provider)` | native subagent provider `opencode-<id>` (plus the routed `opencode-auto`) |
| `ctx.subagents.startActivation({ provider, label, prompt, parent, signal, delivery, outputSchema?, opencodeSelection? })` | `opencode_delegate` publishes one external child per call; the returned `childId` is the remote session id. `outputSchema` feeds the seam's structured-output contract; `opencodeSelection` is the plugin's private spec field (dsh forwards unknown fields to `provider.start()`) carrying the remote `agent`/`model`/`title` |
| `ctx.subagents.getProvider(name)` | pre-flight check that the per-server provider name is registered instead of an opaque runtime error |
| `ctx.approval.request(...)` | remote permission → dsh approval card |
| `ctx.userQuestions.ask(...)` | remote question → dsh user-question UI |
| client bundle `window.__ModuleLoader__`, `ctx.slots.inject("plugins.detail.section")` | plugin page section |

## Gates

`npm run check` is the offline gate; CI (`.github/workflows/check.yml`) runs the same command on
pull requests and on pushes to `master`:

1. `scripts/check.mjs` — `node --check` over `lib/`, `scripts/`, `test/` (a syntax error in the
   browser bundle would otherwise ship green, since no test imports it), client-bundle source
   assertions, and observation-registry smoke checks.
2. `scripts/check-manifest.mjs` — identity/engines, bundle + `inject` declarations, `exports`
   subpaths **resolved through Node's self-reference** (this is what silently breaks the locale),
   locale `meta` parity across languages, icon format/size, `files` coverage, and version agreement
   between `package.json`, the latest released `CHANGELOG` section and an exact-match git tag.
3. `node --test` — the offline suite.

Each gate has been exercised against a deliberately broken tree (missing export, version mismatch,
oversized icon, injected syntax error) and fails on all four.

## v1 policy (removed)

- **OpenCode 2 is the only supported generation.** OpenCode 1.x (1.18.x) was frozen in 0.7.2 and
  is **removed in 1.0.0**: a server that answers as v1 (old server, or no `/api/info`) fails every
  call with `opencode.v1_unsupported` and an actionable "requires OpenCode 2.x" message. An explicit `apiVersion: 1` is ignored (`auto` probing then rejects the server), because v1 support cannot be pinned back on.
- **The v1 rows below are historical** and kept for migration context; they are not a support
  commitment.
- **Field verification is v2-only.** `npm run e2e` and the weekly-free maintenance checks run
  against real OpenCode 2 servers; there is no v1 fixture in the suite anymore.
- **New features land on v2 only** — `opencode_usage`, the board's "finished, not looked at"
  partition, the `background` status, the insights page (including the lazy per-skill scan) and
  `POST /api/opencode-client/seen` all depend on v2-only data (`time.viewed`,
  `POST /session/{id}/view`, `step.ended`, `/experimental/job`, `/experimental/session/stats`,
  `skill` tool messages).

## OpenCode compatibility

Only OpenCode 2 is supported (**v1 removed in 1.0.0**). Calls go through
`@opencode/client` (pinned `2.4.2`) and carry HTTP Basic auth (username `opencode`, password from
the serve process' `OPENCODE_SERVER_PASSWORD`); a few diagnostic fallbacks (v1 `/global/health`,
`/probe`'s second `/info`, permission/form polling) still use the hand-written transport. `apiVersion: auto|2` is accepted (`auto` probes
`/api/info` through `client.server.info()`); a missing password or HTTP 401 records one diagnosable
reason on `server.versionProbe`, and any v1 answer is rejected — never silently routed to old paths.
Stats come from `client.experimental.session.stats()` and running sessions from
`client.session.active()` (2.1.0 SDK Phase 1); the v1 `/global/health` fallback stays the one
hand-written probe request (diagnosis only, v1 is unsupported).

| Capability | OpenCode 2 |
|---|---|
| Version/health probe | `/api/info` via `client.server.info()` (v1 fallback `/global/health`, diagnosis only) |
| Project/session discovery | `/api/project` (`canonical`), `/api/session` (`{data,cursor}`, `location.directory`, `?directory=`) |
| Messages | `content[]`; first page `order=desc`, later pages `cursor` only; presented oldest-first |
| Agents | `/api/agent` (`id`/`name`/`mode`/`hidden`) |
| Models | `/api/provider` + `/api/model` + `/api/model/default` |
| Commands / skills / references / MCP | `{location,data}`; commands keep name/description, skills expose `path`, MCP `status` is an object |
| Prompt | `prompt` `{text,files}` returns `SessionInboxUser`; agent/model are session state (`/agent`, `/model`); fire-and-forget surfaces the inbox `id` (2.4) |
| Session context (2.2.0) | `/api/session/{id}/context` → `SessionMessageInfo[]` (**requires OpenCode ≥ 2.4**; a probed 2.0–2.3 server answers a version hint before the call); surfaced as a compact read-only summary by `opencode_session_context` (no text echoed; non-array payloads are a shape error) |
| Inbox (1.5.0) | `/session/{id}/inbox` (list/update/cancel) — **requires OpenCode ≥ 2.4**; when the probe reports 2.0–2.3, `opencode_inbox` answers an actionable "requires OpenCode >= 2.4" hint before calling. A failed/inconclusive probe is not reported as an old version. `prompt`'s `delivery` field is not guaranteed on <2.4 (an old server may ignore it or answer 400) |
| Completion | `session.execution.succeeded\|failed\|interrupted` + `idle` message `outcome` |
| Abort | `/session/{id}/interrupt` (`{interrupted}`) |
| Status | `/session/active` via `client.session.active()` |
| Permissions | session-scoped `/session/{sid}/permission` + `/reply {decision: once\|always\|reject}` |
| Questions | forms: `/session/{sid}/form` + `/reply {answer:{key:value}}` / `DELETE` |
| Shell | asynchronous `POST /api/shell` + `/api/shell/{id}/output` (output pages followed via `cursor`, truncation reported) |
| VCS status/diff | `{location,data}`, `mode=working\|branch\|committed` (`git`→`working`) |
| File read / find | raw `/api/fs/read`, `/api/fs/find` (file paths only); content search emulated with workspace `grep` via `/api/shell` |
| Fork / summarize / init / children | `/fork {before}`, `/compact`, built-in `init` command, `/session?parentID=` |
| Share / tool ids | **not available** (explicit error, never silent empty data) |
| Session todos | no endpoint; derived from the last `todowrite` tool call (`state.input.todos`) |
| Model variants | `/api/model` `variants[]` (reasoning-effort ids) surfaced by `opencode_models`; selectable as `provider/model#variant` |

- **Verified against**: OpenCode `2.3.0`, `2.4.2` and `2.4.4` (Linux x64, live servers; v2 surface
  completed 2026-11-20, 2.4.2 added 2026-11-27 with `npm run e2e` 10/10 on two 2.4.2 servers, 2.4.4
  added 2026-12-04 with `npm run e2e` 13/13). `2.4.2 → 2.4.4` is additive: 188 → 201 operations
  (the only rename is `/api/experimental/blob/{id}` → `/{blobID}`, nothing this plugin calls), 556 →
  590 schemas (none removed), `V2Event` gains 3 members and loses none, `Model.Type` gains
  `realtime`/`embedding`/`transcription`.

### Upstream client pinning (2026-11-27)

`@opencode/client` is a generated client released in lockstep with OpenCode core
(`2.4.2` ↔ core `2.4.2`, stable every 0–7 days). This plugin deliberately does
**not** track that cadence:

- the dependency is pinned to an **exact version** (`2.4.2`, no `^`/`~`), and
  `scripts/check-manifest.mjs` fails the build if the range or the lockfile drifts;
- the plugin version (`0.9.x`, `1.0.x`, …) is independent of the OpenCode version;
- upgrades happen **only** when (a) a server version we must support breaks a
  field/endpoint we read, or (b) a feature needs a newer client — each upgrade is
  a deliberate PR with `npm run check`, live `npm run e2e`, and an update to this
  section;
- newer OpenCode versions are best-effort: additive fields are ignored, but we do
  not promise a version we have not run against. A runtime version probe already
  reports the server version on the board.

This trades new upstream capabilities for stability: the observation console
prefers a known-good client over chasing weekly releases.

The same fact is machine-readable in `package.json`:
`"opencode": { "client": "2.4.2", "server": ">=2.0.0 <3.0.0" }`. `client` is the exact
`@opencode/client` build this release is written against and must equal the dependency
(`scripts/check-manifest.mjs` enforces that, plus a bounded `server` range); `server` is the
OpenCode server range the plugin targets, with the verified builds listed above. The plugin
version stays its own on purpose: encoding the base as a suffix (`2.4.2-1`) would make every
plugin fix a semver prerelease, which npm publishes off the `latest` tag and which DSH's plugin
manager excludes from update candidates — so a fix release must not need one.

- All `opencode_*` tools keep their names; no profile can mix v1 and v2 because v1 servers are
  rejected at the transport.
- Transport failures are never degraded into "0 results": 401, HTML/SPA bodies, non-JSON bodies,
  other non-2xx responses and network/timeout errors raise `OpenCodeError`, and per-server
  discovery failures are reported in the tool output.
- Session listing pages the API: the default-visible listing aggregates up to
  `SESSION_MAX_SESSIONS` 1500 rows per server (three requests when every page is a full 500 rows,
  at most 12 requests in total); a server above the cap is reported as `truncated` on `/board`, on
  its board card and in the `opencode_board` sessions line instead of silently losing sessions.
  A short page is not proof of the end: a short page with a non-empty `cursor.next` is followed
  once, because a 2.4.x build/proxy may clamp `limit=500` to a smaller page. If the probe page is
  empty the cursor was phantom and the listing is complete (remembered per server for 10 minutes,
  after which the probe is skipped and a short page costs one request); if it has rows the smaller
  page size is real and the walk continues to the 1500-row cap. A short page without a cursor still
  costs exactly one listing request.
  `opencode_sessions` is **natural paging**, not the board aggregation: each call serves one server
  page of `limit` rows (default 50, cap 200) and hands back that server's own `cursor.next`, so
  `cursor`/`nextCursor` continues right after the last printed row (row 51 of a `limit=50` call, not
  row 1500) with no gap or duplicate. Requests pin `order=desc` (newest-first) so the cursor anchor is
  well defined; `truncated` means the listing is incomplete (a server handed out a
  next page, or the merged multi-server page was cut to `limit` even though no server had a
  cursor); a cursor addresses one server, so with several configured a `server=` must be passed (a
  single-server profile needs none);
  the text says so instead of inventing a cursor. If a server/proxy ignores `limit` and returns more
  rows than requested, the server cursor would start after the unprinted tail, so it is **withheld**
  (`cursorUnsafe`) and the tool explains how to narrow/raise the limit — paging never skips rows. The board keeps its separate bounded aggregation
  (~1500 sessions per server, `SESSION_MAX_SESSIONS`) with its own truncation notice, and the
  archive tool's state join walks up to three pages per partition and says `truncated` when that cap
  is hit (a clamped page size no longer ends the partition walk at the first short page).
  `/list` keeps
  its 1.x response shape (`servers[].projects[]`) but its default view is now the `archived:false`
  one (plus additive `servers[].archivedFilter` and `servers[].truncated` — older clients ignore
  both); older sessions stay reachable
  through `opencode_search`/`sessionChildren`, which still return archived sessions (see the archive
  note above).
- Limitations that stay explicit (never silent): `opencode_share` and `opencode_tools` have no
  endpoint. `opencode_shell` runs asynchronously in the session workspace and does not append a
  message to the session history; `opencode_summarize` maps to `compact` (session's own model, so
  `model` is optional); `opencode_init` runs the built-in `init` command.
- Capability restorations (fallbacks, 0.4.0): `opencode_find(kind=text)` runs a workspace
  `grep -rIn -F` through the async shell (literal substring, first 100 matches, `.git` skipped);
  `opencode_session_info` derives todos from the last `todowrite` tool call; `opencode_messages`
  follows `cursor.next` so long sessions are not truncated at the server page size.
- The live acceptance run is `npm run e2e` (`scripts/e2e-live.mjs`) with
  `OPC_LIVE_URL` / `OPC_LIVE_PASSWORD` / `OPC_LIVE_DIR` and optional `OPC_LIVE_INTERACTIONS=1`.

### 2.4.x deltas (2.3.0 → 2.4.2, measured 2026-11-27)

Compared from the two servers' own `GET /openapi.json` (170 → 188 operations, 515 → 556 schemas):

- **Removed**: only `/api/experimental/schedule*` (6 operations, replaced by
  `/api/experimental/automation*`). This plugin never used schedules, so nothing to migrate.
- **Added**: `POST /api/experimental/job/{id}/cancel`, video (`/api/experimental/generate/video`),
  blob, machine and push endpoints, `GET /api/experimental/skill/{skillID}/file/*`.
- **Nothing this plugin reads was removed.** `V2Event` grew 100 → 102 members
  (`experimental.job.updated`, `experimental.push.updated`); the event schemas mapped by
  `lib/events.js` (`session.text|tool|step|execution|idle.*`) are byte-identical.
- **Additions only** on payloads we parse: `Job.Kind`/`Job.Info` gain `video` and `codemode`
  (unknown kinds flow through the board as-is), `Model.Type` gains `video`,
  `Agent.Info.instructions`, `Model.Info.experimental`, `Skill.Info.content.description`,
  `Session.Inbox.Delivery` (steer/queue) — all optional.
- **MCP protocol default changed `legacy` → `auto`** (2.4.0). A stdio server that only serves the
  `2026-07-28` revision can now fail: the discovery probe is answered too late (`Received a
  response for an unknown message ID` in the server log), opencode falls back to the legacy
  `initialize`, and such a server rejects it. Fix per server: put it under `mcp.servers.<name>`
  (v2 shape) and set `"protocol": "2026-07-28"`. The legacy `mcp.<name>` config shape **silently drops**
  the `protocol` field during normalisation, so setting it there has no effect.
- **First catalog read after a restart can be empty/partial** (2.4.0 restored asynchronous plugin
  loading). `model`/`provider`/`skill`/`mcp` answer with whatever has loaded; subsequent reads are
  complete. Never cache the first snapshot — re-read, or refresh on the matching `*.updated` event.
- **Shell timeout moved to the background** (2.3.1): a command still running at its timeout is no
  longer killed, it becomes a background job (visible via `/api/experimental/job`). This plugin's
  `opencode_shell` contract is unchanged.
- Structured-output and tool-name changes (`experimental_image_generate` → `generate_image`) only
  affect permission allow-lists on the server, not this client.

Subagent dispatch:

- A tool row is bound to one provider, and each `opencode-<server>` provider is bound to one
  OpenCode server, so `opencode_subagent_<server>` is deterministic by construction.
- `opencode-auto` (registered when more than one server is configured, tunable via `routing`) is
  the routing layer: directory coverage → parent stickiness → least running sessions →
  round-robin, with failover to the next candidate when a start fails before publication.
- Routing never changes continuation: a remote session id belongs to one server, so resumed
  sessions must go back to that server (pinned tool or `server` on `opencode_prompt`).
- A failed start leaves no partial run: the provider cleans up before rejecting (seam contract),
  which is what makes failover safe.
- OpenCode creates a session even for a directory it cannot see and only rejects the prompt, so
  the plugin maps `LocationNotFoundError` to an actionable `pathMap` hint.

Known upstream issues that shape the integration:

- Structured output uses prompt-enforced JSON (`schema` parameter) instead of upstream `format`,
  and the result is validated locally.
- Live progress is derived from `session.text.*`, `session.reasoning.*`, `session.tool.*` and
  `session.step.*`, which `lib/events.js` maps to the canonical model.
- `POST /api/session/{id}/wait` returns `503 Session wait is not available yet` on some 2.x
  builds, so completion uses SSE events (`session.execution.*`) with a polling fallback.
- `session.idle` / `session.status` still exist in the 2.3.0 schema but are not emitted for
  completed runs; they are logged as informational events and are never used as completion
  signals.
- Servers are single-tenant and have no server-side federation; multiple servers are aggregated by
  this client.

## SemVer scope (1.0.0)

Covered by the 1.x compatibility promise:

- `opencode_*` tool names and their documented parameters / return shape.
- The config structure: `servers` (`id`/`url`/`password`/`directory`/`agent`/`model`/`apiVersion`/
  `autoSeenDelegations`/`allowedModels`), `permission`, `question`, `pathMap`, `routing`, and
  `delegate` (`autoArchiveAfterHours` — a **2.3.0 addition** to the public config surface; `0` = off
  unless explicitly set; `waitMs` — 2.3.1; `allowedModels` — a **2.4.0 addition**, optional and
  absent = unrestricted).
- **Delegation model allowlist (2.4.0, client-side)**: with `delegate.allowedModels` /
  `servers[].allowedModels` set, `opencode_delegate` / `opencode_prompt` / `opencode_fork` refuse a
  model ref outside the list **before** any remote write (`session.create`,
  `POST /session/{id}/model`, the fork request). A continuation without `model=` reads the session
  once and refuses a re-pinned session; the check fails **open** when that read fails or the session
  reports no model, because it writes nothing. `#*` is a list marker and is refused as a value
  (`model="p/m#*"`). A declared `servers[].allowedModels: []` opts that server out of the fleet list;
  a list whose entries are all invalid is reported on startup and still inherits the fleet list. The
  `model` parameter advertises an `enum` only when every server is restricted and no entry is `#*`.
  No OpenCode version support is involved. Without the option two behaviour changes remain: `#*` is
  refused as a value (it is a list marker, never a valid variant), and `opencode_prompt` rejects a
  non-empty `model=` it cannot parse instead of silently sending the prompt on the session's current
  model; everything else behaves like 2.3.x.
  It is admission control over this plugin's writes, not an ACL: a human can still switch models in
  OpenCode's UI, `opencode_summarize` / `opencode_command` / `opencode_init` run on the session's
  current model, and dsh subagent rows bound to `opencode-<id>` cannot pass a model (give that server
  a `servers[].model` default).
- The 16 host routes in the 1.x compatibility promise: the 12 routes the 1.x line already listed
  (`/api/opencode-client/board`, `/about`, `/list`, `/probe`, `/seen`, `/usage`, `/insights`,
  `/insights/activity`, `/insights/skills`, `/upgrade`, `/servers`, `/servers/remove`), plus
  `/delegations`, `/servers/update` and `/sse/retry`, which **2.1.0** explicitly brings under the
  promise (the bundled UI already called them), and `/policy` — a **2.4.0 addition**: `GET` returns
  the effective delegation model policy, `POST { fleet?: string[], servers?: { [id]: string[] | null } }`
  writes it through the Host config editor (strict: an unparseable ref is a 400, never a silent drop).
  `/list` keeps its historical 1.x coverage and is **revisited at `3.0.0`**; removal is not promised.
- **`/upgrade` deprecated in 2.3.0 (not removed)**: the bundled UI stopped calling this route when
  the settings page dropped its own upgrade check (version updates now go through the Host's plugin
  manager). It stays in the promise with an unchanged request/response shape for external scripts;
  only the bundled UI no longer uses it, and removal is planned for **`3.0.0`**.
- **`/about` deprecated in 2.3.0 (not removed)**: same scope E change — the About block is static
  identity, so the bundled UI no longer calls the route. It stays in the promise with an unchanged
  shape for external scripts, and removal is planned for **`3.0.0`** together with `/upgrade`.
- **`/seen` server resolution (tightened in 2.1.1, not a removal)**: the route follows the tool-side
  contract — an omitted `server` is accepted only when one remote is configured, and an unknown id
  answers 400 instead of silently writing the read marker to the first configured server. The
  bundled UI always sends the id it is looking at, so the promise is about route shape, not about
  preserving the old fallback.
- **Automatic read marker for completed delegations and awaited waits (added in 2.1.2, opt-out)**:
  once dsh consumes a `completed` delegated run — async provider `settle()` and the synchronous
  `waitAssistant.finish()` hook used by `opencode_prompt(wait=true)` / `runCommand` / `initSession`
  alike — it pushes OpenCode's own `POST /session/{id}/view` with the idle watermark captured while
  the wait still owned the session (`lib/sessions.js` `markSessionSeen`). Upstream `Session.view` is
  monotonic (`input.idle > time.idle` or an already-viewed marker is a no-op; otherwise
  `time.viewed = max(input.idle, viewed)`), so a captured — even slightly stale — watermark only
  marks what dsh consumed and a later turn stays unread; the helper never re-reads the session's
  current idle. The async provider also drops the cached listing (and clears the local observation
  row when the host provides one) so the run leaves the board's "finished, not looked at" section
  instead of waiting for a manual `/seen`. Only an explicit normal completion is marked read
  (whitelist: `finish=stop` / `tool-calls`); failed / aborted / `max-tokens` / `refusal`
  (`length` / `content-filter` / `safety`) / `error` / `unknown` / missing-finish runs are
  deliberately left unread (the sync hook uses the same whitelist), and a server's
  `autoSeenDelegations: false` restores the previous "everything stays
  unread" behaviour for **both** paths (the view write is skipped). Config note:
  `servers/update` keeps the field, but `POST /servers` replaces the whole entry — **re-adding a
  server with the same id resets `autoSeenDelegations` to its `true` default**, so re-enter `false`
  if needed. The endpoint is OpenCode-owned and already used by `/seen`, so no host-route or tool
  contract changes.

Deprecation policy: `opencode_subagent` and `POST /api/opencode-client/delegate` were deprecated in
`1.4.1`, kept through the 1.x line, and removed in **`2.0.0`**. New integrations use
`opencode_delegate` (async), `opencode_prompt(wait=true)` for same-turn continuation, or a dsh native
provider.

Explicitly **not** covered:

- The tool-mirror host routes removed in **`2.1.0`** (28 of them: `/sessions`, `/messages`,
  `/fork`, `/summarize`, `/init`, `/children`, `/shell`, `/git/*`, `/file`, `/find`, `/models`,
  `/commands`, `/skills`, `/tools`, `/references`, `/command`, `/agents`, `/session-info`, `/share`,
  `/events`, `/status`, `/prompt`, `/abort`, `/search`, `/mcp`, `/progress`, `/session`): tools
  provide those capabilities and they are **not** part of the HTTP contract. A host route is added
  back only when a real caller exists (`/list` is the exception still under the promise).
- The dsh host seam (`engines.dsh`, slots/services) — it follows dsh, not this plugin.
- The OpenCode upstream HTTP API and `@opencode/client` — pinned and upgraded independently.
- UI layout, copy and `localStorage` keys.

Breaking changes bump **major**, additive changes **minor**, fixes **patch**. Releases go to npm
from an annotated `v<version>` tag: `.github/workflows/publish.yml` runs the gates, publishes with
npm trusted publishing (OIDC) so every tarball carries a provenance attestation naming the tag and
commit it was built from, and creates the matching GitHub Release from the CHANGELOG section. The
Host's plugin manager performs the version check against npm `dist-tags.latest` (not GitHub
Releases), so a release cannot be missed even before the Release page exists; since **2.3.0** the
plugin's own UI no longer runs that check (its settings About block is static).

## 2.0.0 breaking changes

- **Blocking delegation removed**: the `opencode_subagent` tool and `POST /api/opencode-client/delegate`
  are gone. Replacements: `opencode_delegate` (async; schema/agent/model/title supported) for one-shot
  launches, `opencode_prompt(session=…, wait=true)` to continue a session and wait for that turn.
  Attachments are not supported on the async path — put the files in the remote workspace.
- 1.x remains the migration target for callers that still need the blocking tool (last 1.x: 1.5.0);
  there is no HTTP replacement for `POST /delegate`.
- The ledger now records only provider-path runs (`kind: subagent`).

## Versioning policy

- `0.y.z` while pre-1.0; **minor** bumps add capabilities, **patch** bumps fix bugs/compat.
- `1.0.0` removes the v1 API and moves the transport to `@opencode/client`; after it, breaking
  seam/API changes bump the **major** version and are listed in `CHANGELOG.md`.
- `CHANGELOG.md` records the tested dsh/OpenCode versions per release.
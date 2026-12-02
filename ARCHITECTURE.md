# Architecture

`dsh-opencode-client` is a dsh plugin (host plugin + Web client bundle) that treats one or
more remote `opencode serve` instances as its backend. It does not reimplement OpenCode;
it is another OpenCode client, hosted in dsh. It requires **OpenCode 2.x** (`/api/*` + HTTP
Basic); the version is probed per server, v1 is rejected, and tools/routes consume one
normalized surface. HTTP calls go through the official `@opencode/client` package, pinned to an
exact version (`2.4.2`); the base a release targets is declared in `package.json`
(`opencode.client` / `opencode.server`) rather than in the plugin version, and the release gate
keeps the declaration equal to the pin.

## Process / component map

```text
dsh web host process
├── lib/index.js                 wiring: config → services → routes/providers/tools/SSE; probes and logs each server's API version
│   ├── lib/config.js            normalizeServers / normalizeApiVersion / parseModel / parsePathMap
│   ├── lib/http.js              server probe via client.server.info() (ensureApiVersion / apiVersionOf),
│   │                            Basic auth, OpenCodeError, v1 rejection, location helpers
│   ├── lib/oc-client.js         @opencode/client factory per server (id+url+password), call timeout +
│   │                            error mapping (ocCall / resetOcClients)
│   ├── lib/events.js            v2 event model: wire format → canonical event, completionKind
│   ├── lib/sessions.js          normalized read surface: discovery, messages, status, agents, session-info, share, abort,
│   │                            usage/stats and per-directory cost attribution
│   ├── lib/catalog.js           models/commands/skills/tools/references/search/MCP
│   ├── lib/workspace.js         async shell (submit/poll/read), git status/diff, read file, find
│   ├── lib/manage.js            fork, children, summarize/compact, init
│   ├── lib/delegate.js          prompt construction ({text, files}), extractAssistant, waitAssistant,
│   │                            syncPrompt/asyncPrompt
│   ├── lib/session-run.js       shared lifecycle: ensureSession, prepareTurn, trackRun, sendSessionMessage, abortRemote
│   ├── lib/activation.js       opencode_delegate: per-call provider + native dsh subagent activation
│   ├── lib/links.js            OpenCode web-UI deep links (/server/<base64url>/session/<id>) for tool results and notices
│   ├── lib/provider.js          native dsh subagent provider (external backend)
│   ├── lib/interactions.js      remote permission/form → dsh approval / userQuestions
│   ├── lib/sse.js               per-server SSE via `client.event.subscribe`; supervisor (reconnect/health), frame guard, idle listeners, events ring
│   ├── lib/observation.js       (server, session) registry: running/pending/jobs/SSE merged into one status;
│   │                            a fresh listing prunes deleted rows (truncated listings additionally
│   │                            correct rows archived below the page floor via the archived partition)
│   ├── lib/pending-text.js      one-line text for a pending permission/form (single implementation)
│   ├── lib/snapshot.js          invalidate a server's cached session listings (default-all + visible;
│   │                            + epoch vs in-flight)
│   ├── lib/jobs.js              v2 background jobs (`/experimental/job`): work that outlives the turn
│   ├── lib/insights.js          windowed fleet insights + 30-day daily activity (sessions/tokens/steps)
│   ├── lib/skills.js            per-skill counts: walks messages for `skill` input.id (lazy, cached)
│   ├── lib/ledger.js            delegation ledger: one bounded row per delegated run (in-process ring)
│   ├── lib/delegation-registry.js durable registry of plugin-created sessions (ctx.storageDomain) —
│   │                            archive eligibility, minimal fields, fail-open
│   ├── lib/session-archive.js   reversible archive: PATCH /session/{id} {archived}, paged archive-state
│   │                            joins for delegated sessions, 401/404/405 diagnostics
│   ├── lib/auto-archive.js      opt-in automatic sweep (scope D): candidate filter → session.get
│   │                            liveness read → PATCH → confirm → per-row backoff + per-server
│   │                            cooldown; off by default, first pass ~2 min then hourly, 50 attempts
│   │                            per pass
│   ├── lib/run-usage.js         per-session token/cost counters fed by `session.step.ended`
│   ├── lib/structured.js        JSON-schema subset (type/required/properties/items/enum) for structured output
│   ├── lib/version.js          OpenCode update lookup kept only for the deprecated `/upgrade` route
│   │                            (external scripts); 24 h success / 1 h failure cache
│   ├── lib/about.js             own version/repository + npm release check, kept only for the
│   │                            deprecated `/about` route (external scripts; 24 h / 1 h failure cache)
│   ├── lib/board.js             shared refresher behind /board, /list row status and opencode_board
│   │                            (fresh listing → observation.retain)
│   ├── lib/routes.js            /api/opencode-client/* host routes (15: 12 UI + `/about`, `/upgrade`
│   │                            (deprecated, removed at 3.0.0) and `/list`, revisited at 3.0.0)
│   └── lib/tools.js             30 model-facing opencode_* tools
└── lib/client.js                browser bundle: "OpenCode Client" plugin-page section

remote machines
└── opencode serve               OpenCode 2 HTTP API (`/api/*` + Basic) + SSE
```

Archiving (`lib/session-archive.js`, `lib/auto-archive.js`) is **reversible visibility
maintenance**: it only PATCHes `{archived}` on sessions the durable registry proves this plugin
created by delegation, never changes messages or history, and never deletes a session.

## OpenCode 2 surface

| Layer | OpenCode 2 | Code |
|---|---|---|
| Transport / auth | Probe `/api/info` via `client.server.info()` (Basic, user `opencode`); calls go through `@opencode/client` (`2.4.2`); a v1 answer is rejected with `opencode.v1_unsupported` | `http.js`, `oc-client.js` |
| Session read surface | `/info`, `/project` (`canonical`), `/session` (`{data,cursor}`, `location.directory`; the default-visible readers pass `archived:false`, history aggregates omit it and a 400 gets one retry without it + a per-server capability bit), `/agent` (`id`/`name`/`mode`/`hidden`), `/session/active` | `sessions.js` |
| Messages | `content[]`; paged with `cursor` (first page `order=desc`), reversed to oldest-first in the output | `sessions.js` |
| Models / commands / tool discovery | `/provider` + `/model` + `/model/default`, `/command`, `/skill`, `/mcp` (`status` object); no tool-ids endpoint | `catalog.js` |
| Delegation / prompts | `{text,files:[{uri,name}]}`; agent/model are session state (set at creation or via `/session/{id}/agent` / `/model`); `/prompt` | `delegate.js`, `session-run.js` |
| Completion | `session.execution.succeeded` / `failed` / `interrupted` + the `idle` message `outcome` | `events.js`, `delegate.js` |
| Interactions | session-scoped `/session/{sid}/permission/{rid}/reply {decision}`, `/session/{sid}/form` + `/reply {answer}` / `DELETE`; SSE events, with run-scoped polling as the fallback | `interactions.js` |
| Workspace | async `/shell` → `/shell/{id}` → `/shell/{id}/output`, `/vcs/*` (`mode=working` / `branch` / `committed`), raw `/fs/read`, `/fs/find` (files only) | `workspace.js` |
| Management | `/fork {before}`, `/compact`, built-in `init` command, `/session?parentID=` | `manage.js` |
| Session lifecycle | `PATCH /session/{id} {archived:true\|false}` (204) + `session.get` `time.archived` / `archived=true` listing; reversible, delegated sessions only, running delegations refused unless `force=true`; 404 after the PATCH writes `archiveHandledAt` only | `session-archive.js`, `delegation-registry.js` |
| Insights (board top area) | windowed aggregates from `/experimental/session/stats` (tools=detail) + session counts; daily series is steps-only | `insights.js` |
| Skill usage | walks session messages for `skill` calls and their `input.id` (lazy endpoint, 10-min cache, `truncated` flag) | `skills.js` |
| Upgrade hint | **deprecated since 2.3.0**: kept only for the deprecated `/upgrade` route (external scripts) — latest release from the official update service (the local API has no check endpoint), 24 h success / 1 h failure cache. The UI no longer starts the check: no version chip, no detail badge and no server-card upgrade arrow | `version.js` |
| Background jobs | `/experimental/job` (experimental) lists running jobs; the board shows their session as `background` even though `time.idle` is set | `jobs.js`, `observation.js` |
| Removed v1 endpoints | no share/tool-ids endpoints; text find and todos restored via v2-native fallbacks (workspace `grep`; todos from `todowrite`) | `sessions.js`, `catalog.js`, `workspace.js` |

Read surfaces are normalized in `sessions` / `catalog` / `workspace` / `manage`, so `tools.js` and
`routes.js` never branch on the API version. `delegate.js` and `session-run.js` own prompt and
completion handling; `interactions.js` owns the interaction protocol; `events.js` maps the v2 wire
format onto the canonical event model.

## Data flows

### Tool / route call (direct operation)

```text
model tool call ──▶ lib/tools.js ──▶ lib/oc-client.js ──▶ @opencode/client ──▶ opencode HTTP API
HTTP route call ──▶ lib/routes.js ──┘
```

`oc-client.js` caches one client per server (id + url + password), applies a per-call timeout and
maps client failures to `OpenCodeError`; `@opencode/client` owns paths, Basic auth and response
envelopes. `http.js` probes `/api/info` through its own minimal generated client
(`client.server.info()`); a status-capturing `fetch` hook keeps the 401/403/404/HTML/non-JSON
diagnosis and restores the hand-written transport's guarantees (no redirect following, parse-first
JSON, an 8 MiB response cap). The probe instance is created locally instead of imported from
`oc-client.js`: that module awaits `requireV2` (→ `ensureApiVersion` → probe), so reusing it here
would self-deadlock and close an import cycle. Hand-written `requestRaw` calls now only back the
v1 `/global/health` diagnostic fallback, the parse-first re-read in the per-session
permission/form fallback (old builds answering a bare array or non-JSON), and
`scripts/e2e-live.mjs`'s `/config/providers`; every other call is a generated-client call. tools/routes are version agnostic; an
unsupported endpoint or argument becomes an explicit `OpenCodeError` or tool error text, never
empty data.

Direct calls never involve a remote model: shell commands, file reads, git status/diff,
catalog listings, search, abort, prompt send are deterministic HTTP requests.

### Observe page (board + insights) data flow

```text
client scheduler (1s tick, keyed, priority, max 3, heavy serial)
  ├─ board store   5s: refresh=1 every 3rd tick, else refresh=0 (host observation snapshot)
  │                dedupe payload → no notify when nothing changed
  ├─ insights      120s  /insights?days=N     (SWR 60s, warmed at boot)
  ├─ activity      600s  /insights/activity   (per-day cache; past days immutable)
  ├─ skills        600s  /insights/skills     (heavy, starts after insights)
  └─ usage         120s

first paint: skeleton + equal-height placeholders (asyncSlot / boardSkeleton from the
last board shape in localStorage); below-the-fold blocks mount via LazyRender
(IntersectionObserver, 400px margin) instead of building their DOM on mount.

routes.js wraps the history scans in lib/swr.js (stale-while-revalidate, single flight);
lib/warm.js pre-warms board / insights(7d) / activity(30d) after the first probe;
lib/insights.js keeps per-(server,day) activity aggregates (past days for the process
lifetime, today 60s); lib/sessions.js single-flights collectStats per server.
```

`lib/interactions.js` answers permission requests (host approval card, configured mode, or pending
for sessions dsh did not start) and records each one through `lib/permissions.js`; `/board` exposes
that per server as `permissions` for the board's diagnosis chip.

Debug: `localStorage.setItem("dsh-oc-perf", "1")` + reload exposes `window.__dshOcPerf`
(`marks`, `longTasks`, `slowFrames`, `dump()`); off by default.

### Delegation (agent-mediated)

```text
native subagent provider
  → ensureSession (create or reuse; new titles: "dsh delegate: <task excerpt>" /
       "dsh subagent: <label> · <task excerpt>", or an explicit title=)
       create carries location.directory + agent/model
  → trackRun (activeRuns + interaction bridge + snapshot invalidation)
  → prepareTurn (continuation: POST /session/{id}/agent and /model write session state)
  → buildPrompt ({text, files:[{uri,name}]})
  → POST /session/{id}/prompt
  → wait: SSE completion events + message-polling safety net (5s with a subscriber, 1.5s without)
       session.execution.* / idle message outcome
  → settle: text output / structured; cleanup tracking
```

The native provider (`lib/provider.js`) implements the dsh out-of-process seam
(`start → {id, result, dispose}`) and reuses exactly the same lifecycle as the
the `opencode-<server>` provider. See `docs/subagent-seam.md`.

Async delegation (`lib/activation.js`, tool `opencode_delegate`) calls the host's
native `ctx.subagents.startActivation({ provider, label, prompt, parent, signal, delivery: 'parent' })`:
the tool returns once the activation is published, and the dsh runtime owns the
subagent tree, catalog entry, completion notice and idle-parent wake-up. The
provider is chosen per call (`server` → `opencode-<id>`), so one tool serves any
number of remotes — no per-server tool rows and no auto-routing. External
providers are one-shot (no `send_message`); the returned `childId` is the remote
session id, so `opencode_prompt(session=)` continues it later. The async path has
supported `schema` (validated result in the completion notice) and the remote
`agent`/`model`/`title` selection (carried as the plugin's `opencodeSelection` spec
field) since 1.4.1; attachments are unsupported on the async path (2.0 removed the blocking tool),
removed in 2.0.0; use the async path instead.

### SSE pipeline

```text
client.event.subscribe({signal}) (@opencode/client) per server
  → SDK owns the wire: GET /api/event (Basic), SSE framing, JSON decode, shared connection
  → plugin owns the supervisor the SDK does not provide: reconnect/backoff, "200 that dies
    young is a failure", give-up + manual retry, heartbeat/connect watchdogs, abort/dispose,
    and a ClientOptions.fetch body guard that drops one oversized frame (>16 MiB) instead of
    ending the stream; the hook also supplies the HTTP status/content-type the SDK folds away
  → normalizeEvent (lib/events.js): session.text / reasoning / tool / step / execution.* /
    permission.* / form.* → canonical event
  → completionKind: session.execution.* only
  → observation hook (onEvent) → GET /board partitions (needs-you / running / background / idle)
  → server.progress (tool, elapsed, tail) → opencode_progress, GET /list.activeTool
  → completion listeners (execution.succeeded / failed / interrupted) → delegation wait
  → permission.asked / form.created → interaction bridge (SSE fast path)
  → the same canonical events also feed the run-scoped watchInteractions poller as a fallback
    (session-scoped /session/{sid}/permission, /form)
```

The hand-written `GET /api/event` parser and reconnect loop were removed in 2.1.0 (SDK Phase 2);
the SDK never reconnects by itself, so the supervisor above is still required. Feasibility
evidence: `docs/plans/2026-12-01-sdk-phase2-event-subscribe-spike.md`.

`GET /list`'s `running` count is not SSE state: the route computes it from `collectStatus`
(`/session/active`) plus `server.progress`. `server.sessionState` in `lib/sse.js` is written by the
stream but read by neither `/board` nor `/list`.

### Interaction bridge

```text
remote permission.asked ──▶ interactions.handlePermission
  ├─ run has a dsh agent + permission: ask → ctx.approval.request
  │    └ POST /session/{sid}/permission/{rid}/reply {decision: once|always|reject}
  └─ otherwise                            → deterministic allow/reject
remote form.created ──▶ forward only for tool-initiated runs
  └ POST /session/{sid}/form/{fid}/reply {answer:{key:value}}; dismissal is DELETE
```

Form fields are typed (`string` / `number` / `integer` / `boolean` / `multiselect`); the reply is
assembled per field `key` into `{key: value}`, and dismissal (reject / user close) is a `DELETE`.

## Design decisions

| Decision | Rationale |
|---|---|
| Delegation path | Async-only since 2.0: `opencode_delegate` (native activation) plus `opencode_prompt(wait=true)` for continuation. The blocking tool and `POST /delegate` were removed; attachments are unsupported by the async seam and go through the remote workspace instead (#101). |
| Require OpenCode 2 and reject v1 at the transport | one supported generation keeps the read surface small; an old server fails with an actionable error instead of silently degrading |
| Normalize read surfaces in `sessions` / `catalog` / `workspace` | all tools consume one shape; API differences stay centralized and testable instead of leaking into tool definitions |
| Pin `@opencode/client` to an exact version | upgrades are deliberate: compatibility is verified, then the pin is bumped and released independently |
| Probe once and record failures | a 401 means a bad password; other failures are diagnosable (startup log + `server.versionProbe`) instead of silent |
| Probe through `@opencode/client` (`client.server.info()`) while `requestRaw` remains only for three documented fallbacks | the probe keeps its status-based diagnosis via a `fetch` hook (no redirects, parse-first JSON, 8 MiB cap), and a local instance avoids the `oc-client` → `requireV2` cycle/self-wait; 2.1.0 also moved SSE, `/probe`'s info check and the per-session pending transport onto the generated client (its parse-first re-read for malformed old builds remains) |
| Transport failures raise `OpenCodeError`, never degrade to empty data | 401, HTML/SPA, non-JSON, non-2xx and timeouts are explicit errors, so "0 results" cannot mask a real failure |
| Capabilities without a v2 endpoint fail explicitly | share, tool ids, text find and session todos have no replacement endpoint; return a clear error/hint |
| Structured output is prompt-enforced, not `format=` | schemas stay portable across models; result is validated locally |
| Native subagent provider advertises `outputSchema` only | schema requests are honored by prompt constraint + local validation (`lib/structured.js`); `agentOptions`/`agentPreset`/`maxDepth` cannot be honored and are refused before start |
| One shared session-run lifecycle | delegate tool and native provider must not drift in timing/abort/cleanup |
| Delegation model allowlist sits at the write chokepoints and the shared lifecycle | `ensureSession` (create) and `prepareTurn` (switch) are the only places that write a remote model; the continuation read lives in `sendSessionMessage`, so every caller of the shared lifecycle gets it and the tool layer adds only the `enum` and the fork pre-check; a refusal happens before any remote write |
| Multi-server aggregation in the client | opencode has no server-side federation |
| Plugin page is read-mostly + open-in-OpenCode | deep interactive editing belongs to the OpenCode UI |

## Adding a feature (checklist)

1. Pure API helper in the matching module (`sessions`/`catalog`/`workspace`/`manage`); use
   `ocCall` + `@opencode/client`, and never put HTTP calls or version checks directly in `tools.js`.
2. Check the OpenCode 2 path, envelope and directory scoping before adding an endpoint, and add a
   case to `test/v2-surface.test.js`.
3. Route in `lib/routes.js` only if the Web page or an external client needs it.
4. Tool in `lib/tools.js` (register via `ctx.effect`; deps passed from `lib/index.js`).
5. Wire in `lib/index.js` if new services/options are needed.
6. Update `scripts/check.mjs` when a new module export should be smoke-checked.
7. Docs: README feature list, CHANGELOG, COMPATIBILITY, TODO checklist.

#!/usr/bin/env node
/** Offline smoke checks for the plugin modules (no network, no dsh runtime). */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as entry from '../lib/index.js'
import { normalizeServers, normalizeApiVersion, normalizeDelegateOptions, normalizeAutoArchiveHours, parseModel, parsePathMap } from '../lib/config.js'
import { apiPath, describeApiVersion, jsonResponse, OpenCodeError } from '../lib/http.js'
import { completionKind, eventTarget, normalizeEvent } from '../lib/events.js'
import { extractAssistant } from '../lib/delegate.js'
import { stopReasonFor } from '../lib/provider.js'
import { parseStructured } from '../lib/structured.js'
import { collectModels, collectCommands, collectSkills, collectToolIds, collectReferences, runCommand, collectSessionSearch, collectMcpStatus } from '../lib/catalog.js'
import { runShell, gitStatus, gitDiff, readRemoteFile, findFiles, findText } from '../lib/workspace.js'
import { forkSession, summarize, initSession, sessionChildren } from '../lib/manage.js'
import { abortSession, collectPending } from '../lib/sessions.js'
import { createObservation, observationKey, describePending, OBSERVATION_STATUSES } from '../lib/observation.js'

// Client bundle smoke: the helpers the card click depends on must exist (a
// refactor once deleted boardSessionUrl and clicks died silently).
// Syntax gate: `client.js` is a browser bundle that no unit test imports, and
// the string assertions below only see text — a stray brace would ship green.
for (const dir of ['../lib', '../scripts', '../test']) {
  const absolute = fileURLToPath(new URL(dir + '/', import.meta.url))
  for (const name of readdirSync(absolute).sort()) {
    if (!/\.(js|mjs)$/.test(name)) continue
    const file = resolve(absolute, name)
    try {
      execFileSync(process.execPath, ['--check', file], { stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (error) {
      assert.fail('syntax error in ' + relative(process.cwd(), file) + '\n' + String(error.stderr ?? ''))
    }
  }
}

const clientSource = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
assert.match(clientSource, /function boardSessionUrl\(/)
assert.match(clientSource, /function openOverlay\(/)
assert.match(clientSource, /function BoardPage\(/)
// Server filter persistence: the "全部" chip must go through setFilter, or the
// remembered per-server pick survives a remount and the board sticks to it.
assert.match(clientSource, /function setFilter\(next\)/)
assert.match(clientSource, /function setFilter\(next\)[\s\S]{0,200}localStorage\.setItem\("dsh-opencode-board-server"/)
assert.doesNotMatch(clientSource, /boardChip\("全部"[^\n]*setSelected\("all"\)/)
assert.match(clientSource, /boardChip\("全部"[^\n]*setFilter\("all"\)/)
// Unread completions: the "刚完成 · 未查看" section, the seen report and the run
// line must survive refactors — the section is the whole point of the feature.
assert.match(clientSource, /boardSection\("刚完成 · 未查看"/)
assert.match(clientSource, /function markSeen\(serverId, sessionId, idle\)/)
assert.match(clientSource, /\/api\/opencode-client\/seen/)
assert.match(clientSource, /function boardRunLine\(row\)/)
// The run line used to print OpenCode's raw `finish` enum (`error`, `tool-calls`,
// `length`…): unreadable English next to Chinese copy. Only curated Chinese
// labels may reach the card, and the raw push must not come back.
assert.match(clientSource, /var FINISH_LABELS = \{/)
assert.match(clientSource, /error: "出错"/)
assert.doesNotMatch(clientSource, /parts\.push\(run\.finish\)/)
// Unread rows are `status: idle`, so a card that follows `status` alone turns
// grey and disappears among the idle ones; the violet "done" token + tint is
// what keeps the section visible.
assert.match(clientSource, /--dsw-alias-state-done-primary/)
// The card tint ratios are theme-split CSS variables (`--dsh-oc-*`, matching the
// panel's `.dsh-oc-*` class names): a hardcoded 45% border reads as a focus ring
// on the light theme.
assert.match(clientSource, /--dsh-oc-unread-border/)
assert.match(clientSource, /body:not\(\[data-ds-dark-theme\]\) \.dsh-oc-card-unread/)
// Amber text on the light theme's amber tint is 2:1, so the "needs you" word
// takes the same variable route and is darkened there.
assert.match(clientSource, /--dsh-oc-wait-ink/)
// The whole status palette must stay on host tokens: a literal escapes the light
// theme and quietly drifts from the badges/chips around it (the fallbacks inside
// `var(...)` are fine — they only apply where the host token is missing).
assert.doesNotMatch(clientSource, /(?:color|background|border[A-Za-z]*): "#[0-9a-f]{6}"/)
// Insights layout: the page lives in the host's main slot, so its width comes
// from the sidebar, not the viewport. A viewport @media breakpoint can never
// fire there, and the old 360/420/300 minima overflowed the panel (clipped
// heatmap + a page-wide horizontal scrollbar). The grid must stay on a
// container query, and the column counts must live in the stylesheet — an
// inline gridTemplateColumns would beat the @container rule.
assert.match(clientSource, /\.dsh-oc-insight\{container-type:inline-size\}/)
assert.match(clientSource, /@container \(max-width:1099px\)/)
assert.match(clientSource, /@container \(max-width:839px\)/)
assert.match(clientSource, /@container \(max-width:719px\)/)
assert.doesNotMatch(clientSource, /@media\s*\(max-width/)
assert.doesNotMatch(clientSource, /className: "dsh-oc-(?:top|panels)"[^}]*gridTemplateColumns/)

// The watcher polls `unseen`; without it a just-finished row leaves the polled
// set on the same tick it enters unseen, so the completion toast never fires.
assert.match(clientSource, /payload\.needsMe \|\| \[\]\)\.concat\(payload\.unseen/)

// About block: static identity only since 2.3.0 — the plugin name, the version
// the Host reports for the installed package and the public repository link.
// Version updates belong to the Host's plugin manager, so the client must not
// run its own release/upgrade check: no `/about` or `/upgrade` request, no
// upgrade timer, no 重新检查 / 可更新到 / 已是最新版本 copy. These assertions are
// the source-level half; test/client-render.test.js renders the block.
assert.match(clientSource, /function aboutBlock\(/)
assert.match(clientSource, /data-opencode-about/)
// The in-app feedback entry must reach the repository's issue forms, not a
// blank issue (blank issues are disabled) — a dead link is silent for users.
assert.match(clientSource, /issues\/new\/choose/)
assert.match(clientSource, /\/discussions/, 'the About block must also link Discussions for suggestions')
assert.match(clientSource, /\u590d\u5236\u8bca\u65ad\u4fe1\u606f/, 'the About block must keep the copy-diagnostics button')
assert.match(clientSource, /issues\/new\?template=/, 'a failing server row must link a prefilled bug form')
assert.match(clientSource, /"关于 " \+ OWNER/)
assert.match(clientSource, /var ABOUT_REPOSITORY = "https:\/\/github\.com\/yhuan416\/dsh-opencode-client"/)
assert.match(clientSource, /版本更新请使用上方插件管理器的「版本 \/ 更新」入口/)
assert.doesNotMatch(clientSource, /"version":\s*"\d+\.\d+\.\d+"/)
assert.doesNotMatch(clientSource, /\/api\/opencode-client\/about/)
assert.doesNotMatch(clientSource, /\/api\/opencode-client\/upgrade/)
assert.doesNotMatch(clientSource, /重新检查|可更新到|已是最新版本|无法检查更新|检查中…/)
assert.doesNotMatch(clientSource, /schedulerEvery\("upgrade"/)
assert.doesNotMatch(clientSource, /chromeErrors\.upgrade/)
assert.doesNotMatch(clientSource, /plugins\.detail\.badge/)
assert.doesNotMatch(clientSource, /function aboutChip\(|function AboutBadge|var aboutStore = \{/)
// The old update hint printed an OpenCode CLI upgrade arrow in the server card;
// it died with the /upgrade poll and must not come back as dead code.
assert.doesNotMatch(clientSource, /可升级：opencode upgrade|function versionIsOlder\(/)

// One polling clock for the board page: the old per-effect intervals drifted and
// all fired together on tab focus; the page, toasts and settings share the store.
assert.match(clientSource, /function schedulerEvery\(key, options\)/)
assert.match(clientSource, /boardWatch\.start/)
assert.doesNotMatch(clientSource, /setInterval\(tick, 5000\)/)
assert.doesNotMatch(clientSource, /setInterval\(tick, document\.visibilityState === "hidden" \? 15000 : 8000\)/)
assert.doesNotMatch(clientSource, /document\.addEventListener\("visibilitychange", loadInsights\)/)
// Progressive fill: the insights section is rendered from the first paint with
// per-panel skeletons instead of being gated behind /insights.
assert.match(clientSource, /insightSkeletonRows/)
assert.match(clientSource, /insightBarsSkeleton/)
assert.match(clientSource, /insightActivitySkeleton/)
assert.doesNotMatch(clientSource, /insights === null \? null : insightSection/)
// Placeholder audit: every async block keeps its final box before data lands, so
// a late payload cannot grow the page (board first frame, settings list / usage /
// attribution, About version chip, server strips).
assert.match(clientSource, /function asyncSlot\(props\)/)
assert.match(clientSource, /asyncSlot\(\{\s*state: usage === null \? \(usageError !== null \? "error" : "loading"\) : "ready"/)
assert.match(clientSource, /asyncSlot\(\{\s*state: attribution === null \? \(attributionError !== null \? "error" : "loading"\) : "ready"/)
// A rejected fetch must move the slot to its error state (with a retry), never
// leave it on the skeleton forever.
assert.match(clientSource, /state === "error" && typeof props\.onRetry === "function"/)
assert.match(clientSource, /function readBoardShape\(\)/)
assert.match(clientSource, /function boardSkeletonSection\(title, count\)/)
assert.match(clientSource, /function serverOverviewSkeleton\(count\)/)
// The usage chips wrap onto a second line at normal card widths, so the card
// reserves a 34px usage row plus dedicated 16px health and top-model slots;
// they must not share a wrapping row or the card grows when /usage lands.
assert.match(clientSource, /minHeight: "34px", lineHeight: "17px"/)
assert.match(clientSource, /"top: " \+ stats\.models\[0\]\.model/)
// PR-C: no full collect / re-render on every 5s tick — every third tick asks the
// remotes, the rest read the host snapshot; identical payloads skip notifying.
assert.match(clientSource, /boardWatch\.tick % 3 === 1/)
assert.match(clientSource, /\?idleLimit=60" \+ \(full \? "&refresh=1" : "&refresh=0"\)/)
// Dedupe on a stable projection: /board stamps `at`/`probe.at` on every poll, so
// serializing the whole payload re-rendered every idle card every 5s.
assert.match(clientSource, /function boardSerializationKey\(value\)/)
assert.match(clientSource, /delete probe\.at/)
// A failing /board must surface a failure + retry instead of an endless skeleton.
assert.match(clientSource, /boardWatch\.fail\(error\)/)
assert.match(clientSource, /看板读取失败/)
// A block that already has data still shows a failed refresh (with retry).
assert.match(clientSource, /function staleBadge\(error, onRetry\)/)
assert.match(clientSource, /刷新失败/)
assert.match(clientSource, /function BoardFreshness\(props\)/)
// Delegation provenance on the board (#105): one client-side join, a stable
// dedupe key (no render churn from the 12s ledger poll) and the in-memory caveat.
assert.match(clientSource, /function delegationIndex\(rows\)/)
assert.match(clientSource, /function delegationSerializationKey\(payload\)/)
assert.match(clientSource, /var ledgerWatch = \{/)
assert.match(clientSource, /boardDelegationSection\(ledgerState, ledgerRows, active/)
assert.match(clientSource, /仅本进程/)
// #100 cleanup: one skeleton declaration (no shadowing duplicates), a real
// disposer for module-level scheduler/style resources, and the skills-abort guard.
assert.equal((clientSource.match(/function insightBarsSkeleton\(/g) || []).length, 1)
assert.equal((clientSource.match(/function insightActivitySkeleton\(/g) || []).length, 1)
assert.match(clientSource, /exports\.dispose = disposeClient/)
assert.match(clientSource, /if \(!cancelled\) setSkillsLoading\(false\)/)
assert.match(clientSource, /"更新于 " \+ new Date\(shown\)\.toLocaleTimeString\(\)/)
// Opt-in instrumentation for the "page still feels janky" question.
assert.match(clientSource, /function perfMark\(name\)/)
assert.match(clientSource, /__dshOcPerf/)
assert.match(clientSource, /entryTypes: \["longtask"\]/)
// PR-D: below-the-fold blocks (4 insight list panels, idle session list) are not
// built until they approach the viewport, and the perf dump prints tables.
assert.match(clientSource, /function LazyRender\(props\)/)
assert.match(clientSource, /new IntersectionObserver\(/)
assert.match(clientSource, /h\(LazyRender, \{ minHeight: "235px" \}/)
assert.match(clientSource, /h\(LazyRender, \{ minHeight: \(34 \+ idleGroups\.length \* 280\)/)
assert.match(clientSource, /console\.table\(snapshot\.longTasks\)/)
// PR-E: scrolling the board was the one interaction left that blocked the main
// thread. Collapsed idle cards are capped (it used to render up to ~60), cards
// have a fixed height, and the perf flag records slow scroll frames so a
// re-measure needs no DevTools profile.
assert.match(clientSource, /height: "104px"/)
// PR-F: cards no longer use content-visibility (each card entering the viewport
// forced a layout in the scroll frame); the page scroller gets compositor hints.
assert.doesNotMatch(clientSource, /containIntrinsicSize: "100px"/)
assert.match(clientSource, /willChange: "scroll-position"/)
assert.match(clientSource, /contain: "paint"/)

// Card system (PR-G): one surface for every card/panel — session cards, remote
// strips, KPI cards, insight panels, heatmap and the settings blocks all go
// through cardSurface() so radius/border/background/padding cannot drift again.
assert.match(clientSource, /function cardSurface\(extra\)/)
assert.match(clientSource, /var CARD = \{/)
assert.match(clientSource, /function installCardStyles\(\)/)
assert.match(clientSource, /installCardStyles\(\);/)
assert.match(clientSource, /className: "dsh-oc-card"/)
assert.equal((clientSource.match(/cardSurface\(/g) || []).length >= 8, true, 'cardSurface must be used by every surface')
// asyncSlot bodies must be lazy: building them eagerly dereferenced still-null
// data and blanked the whole settings section (remote CRUD included).
assert.match(clientSource, /typeof props\.render === "function" \? props\.render\(\)/)
// Existing remotes are patchable (rename / re-point / new password) without
// dropping the stored password, which never reaches the client.
const indexSource = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
assert.match(indexSource, /update: function \(id, fields\) \{/)
const updateRouteSource = readFileSync(new URL('../lib/routes.js', import.meta.url), 'utf8')
assert.match(clientSource, /function startEdit\(server\)/)
assert.match(clientSource, /"\/api\/opencode-client\/servers\/update"/)
assert.match(updateRouteSource, /path: '\/api\/opencode-client\/servers\/update'/)
assert.match(clientSource, /render: function \(\) \{/)
assert.ok(existsSync(new URL('../test/client-render.test.js', import.meta.url)), 'client render smoke test must exist')
assert.match(clientSource, /var IDLE_CARD_CAP = 12;/)
assert.match(clientSource, /idleHidden > 0 \? "（还有 "/)
assert.match(clientSource, /function perfWatchScroll\(\)/)
assert.match(clientSource, /slowFrames: perfSlowFrames\.slice\(\)/)
assert.match(clientSource, /return boardSkeleton\(insightBlock\)/)
assert.doesNotMatch(clientSource, /正在采集会话状态…/)

// Server side of the same work: SWR for the history scans, one refresh per
// key, immutable past days, single-flight stats, and a startup warmer.
const routesSource = readFileSync(new URL('../lib/routes.js', import.meta.url), 'utf8')
assert.match(routesSource, /swrCache\.serve\(/)
// Issue #98 E2: a disconnected browser request must abort the remote work it
// started instead of letting /usage and /board finish their full scans.
assert.match(routesSource, /board\.refreshAll\(\{ signal: signal \}\)/)
assert.match(routesSource, /collectStats\(server, \{ from: from, signal: signal \}\)/)
// Issue #90 P3s: strict v1 fallback with its own budget, a structured retry code
// instead of wording matching, and a transient TTL aligned with the board cadence.
const httpSource = readFileSync(new URL('../lib/http.js', import.meta.url), 'utf8')
assert.match(httpSource, /export const LEGACY_PROBE_TIMEOUT_MS = 2000/)
assert.match(httpSource, /Number\.parseInt\(version, 10\) !== 1/)
assert.match(httpSource, /export const TRANSIENT_PROBE_CACHE_MS = 15000/)
// Source anchors only (behavior is asserted in test/http.test.js and
// test/sdk-phase1.test.js): the probe must stay on the generated client, and
// the two read paths must not drift back to the raw/deprecated call.
assert.match(httpSource, /function createProbeClient\(server\)/)
assert.match(httpSource, /client\.server\.info\(/)
assert.match(httpSource, /redirect: 'manual'/)
assert.doesNotMatch(httpSource, /requestRaw\(server, '\/api\/info'/)
assert.match(routesSource, /code: 'retrying'/)
assert.match(clientSource, /payload\.code === "retrying"/)
const sessionsSource = readFileSync(new URL('../lib/sessions.js', import.meta.url), 'utf8')
assert.match(sessionsSource, /statsInflight/)
// Per-caller signal + refcount single-flight: only the last waiter aborts the
// shared request. Behavior is covered by test/cancellation.test.js.
assert.match(sessionsSource, /entry\.controller\.abort\(\)/)
// `client.session.stats` is deprecated upstream (removed in the next minor);
// also catch the quoted/bracket spellings of the same call.
const deprecatedStatsCall = /client(?:\s*\.\s*session\s*\.\s*stats|\[\s*['"]session['"]\s*\]\s*\.\s*stats|\s*\.\s*session\s*\[\s*['"]stats['"]\s*\]|\[\s*['"]session['"]\s*\]\s*\[\s*['"]stats['"]\s*\])\s*\(/
assert.doesNotMatch(sessionsSource, deprecatedStatsCall)
assert.match(sessionsSource, /client\.experimental\.session\.stats\(/)
assert.match(sessionsSource, /client\.session\.active\(/)
assert.doesNotMatch(sessionsSource, /opencodeValue\(server, '\/session\/active'/)
// SDK Phase 2: the SSE wire is parsed by the generated client (no hand-written
// `GET /api/event` parser / reconnect loop), and neither the probe route nor the
// per-session pending fallback may re-introduce a second transport for the same
// URL. The supervisor keeps its own health/reconnect state.
const sseSource = readFileSync(new URL('../lib/sse.js', import.meta.url), 'utf8')
assert.match(sseSource, /client\.event\.subscribe\(/)
assert.doesNotMatch(sseSource, /transport\.transport\.request\(/)
assert.doesNotMatch(sseSource, /function handleEventBlock\(/)
// The frame guard is the one remaining wire-level protection; it must stay
// (match the call point, not the function definition).
assert.match(sseSource, /return limitEventFrames\(response/)
assert.match(sseSource, /droppedFrames/)
// The old transport sent `accept: text/event-stream` and handled parse failures
// distinctly; keep both anchored.
assert.match(sseSource, /headers: \{ accept: 'text\/event-stream' \}/)
assert.match(sseSource, /parseFailures/)
// 2.1.1 §8 P3: the parse-failure counter must stay windowed (behavior is
// asserted in test/sse.test.js) — this is only an existence anchor.
assert.match(sseSource, /export function recentParseFailures\(sse, now\)/)
// PR #123 review: one enqueue per frame (the SDK rejects a >16 MiB read buffer
// before splitting frames), never follow redirects (a 302→401 must stay a
// transient http-3xx), and a complete dropped frame must not enter skip mode.
assert.match(sseSource, /for \(const block of frames\) controller\.enqueue\(/)
assert.match(sseSource, /redirect: 'manual'/)
assert.match(sseSource, /skip: function \(\) \{ sse\.skipping = true \}/)
assert.doesNotMatch(routesSource, /opencodeValue\(/)
assert.match(sessionsSource, /client\.permission\.list\(\{ sessionID/)
assert.match(sessionsSource, /client\.session\.form\.list\(\{ sessionID/)
// The parse-first fallback is deliberate and must stay a call point: the SDK
// refuses non-JSON content types and only unwraps `{data}`.
assert.match(sessionsSource, /opencodeValue\(server, target, \{ timeoutMs: 5000/)
const insightsSource = readFileSync(new URL('../lib/insights.js', import.meta.url), 'utf8')
assert.match(insightsSource, /dailyActivityCache/)
assert.ok(existsSync(new URL('../lib/warm.js', import.meta.url)), 'lib/warm.js must exist')
const warmSource = readFileSync(new URL('../lib/warm.js', import.meta.url), 'utf8')
assert.match(warmSource, /export function scheduleWarm\(/)



// The model-facing board must surface the same partition, or finished-but-unread
// sessions vanish from the agent's view entirely.
const toolsSource = readFileSync(new URL('../lib/tools.js', import.meta.url), 'utf8')
assert.match(toolsSource, /finished, not looked at/)
assert.match(toolsSource, /snapshot\.unseen/)
// Tool contract (#97): one shared server resolver, no silent fallback to the
// first configured server, and mandatory params declared in the schema.
assert.match(toolsSource, /function resolveTarget\(tool, rawId\)/)
assert.match(toolsSource, /function resolveFilter\(tool, rawId\)/)
assert.doesNotMatch(toolsSource, /\|\| defaultServer/)
assert.match(toolsSource, /required: true,/)
assert.ok((toolsSource.match(/required: true,/g) || []).length >= 19, 'mandatory tool params must be required in the schema')
// opencode_board filters before partitioning (behavior in test/tool-contract.test.js).
assert.match(toolsSource, /serverId: wanted/)
// 2.0 removed the blocking path for good: neither the tool nor the route may
// come back without a deliberate breaking release.
assert.doesNotMatch(toolsSource, /name: 'opencode_subagent'/)
assert.doesNotMatch(readFileSync(new URL('../lib/routes.js', import.meta.url), 'utf8'), /api\/opencode-client\/delegate'/)

// Tool count drift gate: the number the code registers, the tool-contract test,
// the README flow diagram and docs/TOOLS must agree. A tool added without the
// docs (or a doc count left behind) fails here instead of shipping a lie.
const registeredToolCount = (toolsSource.match(/name: 'opencode_[a-z_]+'/g) || []).length
  + (toolsSource.match(/catalogTool\('opencode_[a-z_]+'/g) || []).length
assert.equal(registeredToolCount, 30, 'the registered tool definitions are the source of the documented count')
const toolCountSources = [
  ['README.md', readFileSync(new URL('../README.md', import.meta.url), 'utf8'), /tools<br\/>30 × opencode_\*/],
  ['README.md', readFileSync(new URL('../README.md', import.meta.url), 'utf8'), /30 model-facing `opencode_\*` tools/],
  ['README.zh.md', readFileSync(new URL('../README.zh.md', import.meta.url), 'utf8'), /tools<br\/>30 × opencode_\*/],
  ['README.zh.md', readFileSync(new URL('../README.zh.md', import.meta.url), 'utf8'), /30 个面向模型的 `opencode_\*` 工具/],
  ['docs/TOOLS.zh.md', readFileSync(new URL('../docs/TOOLS.zh.md', import.meta.url), 'utf8'), /本插件的 30 个面向模型的工具/],
  ['CONTRIBUTING.md', readFileSync(new URL('../CONTRIBUTING.md', import.meta.url), 'utf8'), /the 30 `opencode_\*` model tools/],
]
for (const entry of toolCountSources) assert.match(entry[1], entry[2], entry[0] + ' must advertise the current tool count')
const contractTest = readFileSync(new URL('../test/tool-contract.test.js', import.meta.url), 'utf8')
assert.match(contractTest, /assert\.equal\(harness\.raws\.length, 30,/, 'test/tool-contract.test.js count must match')

// Observation registry: key shape, precedence, and the board projection.
assert.equal(observationKey('server-a', 'ses_1'), 'server-a\u0000ses_1')
assert.deepEqual(OBSERVATION_STATUSES.slice(0, 2), ['waiting-permission', 'waiting-question'])
assert.equal(typeof collectPending, 'function')
const observationSmoke = createObservation({ now: function () { return 1000 } })
observationSmoke.observeIdentity('s1', { id: 'ses_1', title: 't' })
observationSmoke.observeRunning('s1', new Set(['ses_1']), true)
assert.equal(observationSmoke.rows('s1')[0].status, 'running')
observationSmoke.markPending('s1', 'ses_1', { kind: 'permission', requestId: 'r1', detail: 'bash' })
assert.equal(observationSmoke.board().needsMe.length, 1)
assert.equal(observationSmoke.board().running.length, 0)

// A session deleted while the stream was down must leave the board: a fresh
// (authoritative) listing prunes it, and `session.deleted` invalidates the cached
// listing so the next refresh cannot observe the dead row back.
const staleSmoke = createObservation({ now: function () { return 1000 } })
staleSmoke.observeIdentity('s1', { id: 'ses_gone', title: 'gone' })
staleSmoke.observeRunning('s1', new Set(), true)
assert.equal(staleSmoke.board().idleCount, 1)
assert.equal(staleSmoke.retain('s1', []), 1)
assert.equal(staleSmoke.board().idleCount, 0)
assert.equal(staleSmoke.retain('s1', []), 0)
// Newest-first truncated page: only a missing row that would necessarily have
// been listed (newer than the page floor) proves deletion. The safety gate must
// stay a behavior, not a source-string accident.
const truncatedSmoke = createObservation({ now: function () { return 1000 } })
truncatedSmoke.observeIdentity('s1', { id: 'ses_off_page', title: 'page 2', updatedAt: 100 })
truncatedSmoke.observeIdentity('s1', { id: 'ses_deleted_recent', title: 'deleted', updatedAt: 900 })
truncatedSmoke.observeRunning('s1', new Set(), true)
assert.equal(truncatedSmoke.retain('s1', [], { pageFloorUpdatedAt: 500 }), 1)
assert.equal(truncatedSmoke.board().idleCount, 1)
assert.equal(truncatedSmoke.board().idle[0].sessionId, 'ses_off_page')
assert.equal(truncatedSmoke.retain('s1', [], { pageFloorUpdatedAt: 500 }), 0, 'off-page row is kept')
assert.equal(
  describePending('form', { form: { title: 'Questions', fields: [{ key: 'q0', type: 'string', description: '继续吗？' }] } }),
  'form: 继续吗？',
)

// Unread comes from OpenCode's own markers: idle > viewed, and a viewed session
// returns to idle instead of lingering in `unseen`.
const unreadSmoke = createObservation({ now: function () { return 3000 } })
unreadSmoke.observeIdentity('server-b', { id: 'ses_u', busyAt: 1000, idleAt: 2000, viewedAt: 500 })
unreadSmoke.observeRunning('server-b', new Set(['ses_u']), true)
unreadSmoke.observeRunning('server-b', new Set(), true)
assert.equal(unreadSmoke.board().unseen.length, 1)
assert.equal(unreadSmoke.board().idle.length, 0)
unreadSmoke.observeIdentity('server-b', { id: 'ses_u', viewedAt: 2000 })
assert.equal(unreadSmoke.board().unseen.length, 0)
assert.equal(unreadSmoke.board().idle.length, 1)

assert.equal(entry.name, 'opencode-client')
assert.deepEqual(entry.inject, ['connection'])
assert.equal(typeof entry.apply, 'function')

assert.deepEqual(parseModel('deepseek/deepseek-chat'), { providerID: 'deepseek', modelID: 'deepseek-chat' })
assert.deepEqual(parseModel({ providerID: 'p', modelID: 'm' }), { providerID: 'p', modelID: 'm' })
assert.equal(parseModel('nope'), undefined)

const servers = normalizeServers([{ id: 'server-a', url: 'http://127.0.0.1:4096/', label: 'server-a' }])
assert.equal(servers.length, 1)
assert.equal(servers[0].url, 'http://127.0.0.1:4096')
assert.equal(servers[0].label, 'server-a')
assert.deepEqual(normalizeServers([{ id: '', url: 'http://x' }]), [])
assert.deepEqual(parsePathMap([{ from: '/a/', to: '/b/' }]), [{ from: '/a', to: '/b' }])
assert.equal(normalizeAutoArchiveHours(72), 72)
assert.equal(normalizeAutoArchiveHours('72'), 0, 'a non-number means off, never "archive now"')
assert.equal(normalizeAutoArchiveHours(-1), 0)
assert.deepEqual(normalizeDelegateOptions(undefined), { autoArchiveAfterHours: 0, waitMs: 900000, allowedModels: undefined })
assert.deepEqual(normalizeDelegateOptions({ autoArchiveAfterHours: 72 }), { autoArchiveAfterHours: 72, waitMs: 900000, allowedModels: undefined })
assert.deepEqual(normalizeDelegateOptions({ allowedModels: ['a/b#high'] }).allowedModels, [{ providerID: 'a', modelID: 'b', variant: 'high' }])
assert.equal(normalizeDelegateOptions({ waitMs: 0 }).waitMs, 0, 'waitMs 0 means no deadline')
assert.equal(normalizeDelegateOptions({ waitMs: '1500' }).waitMs, 900000, 'a YAML string keeps the default, it is not coerced')
assert.equal(normalizeApiVersion(undefined), 'auto')
assert.equal(normalizeApiVersion('2'), '2')
assert.equal(normalizeApiVersion('1'), 'auto')
assert.equal(normalizeServers([{ id: 's', url: 'http://x' }])[0].apiVersion, 'auto')
assert.equal(normalizeServers([{ id: 's', url: 'http://x', apiVersion: 2 }])[0].apiVersion, '2')

assert.equal(apiPath('2', '/session'), '/api/session')
assert.equal(apiPath('2', '/api/reference'), '/api/reference')
assert.equal(apiPath('1', '/session'), '/api/session')
const probeError = new OpenCodeError('opencode.unauthorized', 'denied', { status: 401, serverId: 's' })
assert.equal(probeError.name, 'OpenCodeError')
assert.equal(probeError.code, 'opencode.unauthorized')
assert.equal(probeError.status, 401)
assert.equal(describeApiVersion({ version: '2', reason: 'probe-ok', status: 200 }), 'v2 (probe-ok, status 200)')

assert.equal(eventTarget('1'), '/api/event')
assert.equal(eventTarget('2'), '/api/event')
const smokeV2 = normalizeEvent('2', { type: 'session.text.delta', data: { sessionID: 'ses_1', delta: 'x' } })
assert.equal(smokeV2.kind, 'text.delta')
assert.equal(smokeV2.sessionId, 'ses_1')
const smokeV2Done = normalizeEvent('2', { type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
assert.equal(completionKind('2', smokeV2Done), 'succeeded')
assert.equal(completionKind('2', normalizeEvent('2', { type: 'session.idle', data: { sessionID: 'ses_1' } })), undefined)
// 2.1.1 §8 P3: keep only an existence anchor for the wait-lock primitive
// (serialization behavior is asserted in test/v2-surface.test.js).
const delegateSource = readFileSync(new URL('../lib/delegate.js', import.meta.url), 'utf8')
assert.match(delegateSource, /export function withWaitLock\(server, id, work\)/)
assert.equal(normalizeEvent('2', { type: 'future.event', data: {} }).kind, 'unknown')

assert.deepEqual(parseStructured('\u0060\u0060\u0060json\n{"answer":"42"}\n\u0060\u0060\u0060', { type: 'object', required: ['answer'] }), { answer: '42' })
assert.equal(parseStructured('not json', { type: 'object' }), undefined)

const reply = jsonResponse({ ok: true })
assert.equal(reply.status, 200)
assert.equal(reply.headers.get('content-type'), 'application/json; charset=utf-8')
assert.deepEqual(await reply.json(), { ok: true })

assert.deepEqual(extractAssistant({ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'ok' }] }), { text: 'ok', structured: undefined, finish: undefined, rawFinish: undefined, error: undefined })
assert.equal(extractAssistant({ type: 'assistant', rawFinish: 'end_turn', content: [] }).finish, 'stop')
assert.equal(stopReasonFor({ finish: 'length' }, false), 'max-tokens')
assert.equal(stopReasonFor({ finish: 'content-filter' }, false), 'refusal')
assert.equal(stopReasonFor({ finish: 'safety' }, false), 'refusal')
assert.equal(stopReasonFor({ finish: 'unknown' }, false), 'error')
assert.equal(stopReasonFor({ rawFinish: 'end_turn' }, false), 'completed')
assert.equal(stopReasonFor({ finish: 'stop' }, true), 'aborted')

for (const fn of [collectModels, collectCommands, collectSkills, collectToolIds, collectReferences, runCommand, collectSessionSearch, collectMcpStatus, runShell, gitStatus, gitDiff, readRemoteFile, findFiles, findText, forkSession, summarize, initSession, sessionChildren, abortSession]) {
  assert.equal(typeof fn, 'function')
}

console.log('check ok')
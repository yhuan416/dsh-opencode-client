import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

// The client bundle is a browser module (`window.__ModuleLoader__.load`), so a
// full DOM is out of scope here. What this test does is render every surface the
// plugin registers into the host, with data stores still loading, and fail on any
// exception: that is exactly how the settings section once went blank — an
// asyncSlot body built eagerly dereferenced a still-null `/usage` payload.
const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function makeReact() {
  const hooks = []
  return {
    __hooks: hooks,
    reset() { hooks.length = 0 },
    useState(init) { const i = hooks.length; hooks.push(typeof init === 'function' ? init() : init); return [hooks[i], () => {}] },
    useEffect() {},
    useLayoutEffect() {},
    useMemo(fn) { return fn() },
    useCallback(fn) { return fn },
    useRef(init) { return { current: init === undefined ? null : init } },
    useReducer(reducer, init) { return [init, () => {}] },
    useSyncExternalStore(subscribe, snapshot) {
      try {
        const unsubscribe = subscribe(() => {})
        if (typeof unsubscribe === 'function') unsubscribe()
      } catch {
        // store may be in its pre-start state; then the snapshot is just stale
      }
      return snapshot()
    },
    createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children: children.length === 1 ? children[0] : children } }
    },
  }
}

function loadClient(seed) {
  const store = Object.assign({}, seed || {})
  const head = { appendChild() {} }
  const document = {
    head,
    getElementById: () => null,
    createElement: () => ({ id: '', set textContent(value) {} }),
    addEventListener() {},
    removeEventListener() {},
    visibilityState: 'visible',
  }
  const window = {
    localStorage: {
      getItem: (key) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null),
      setItem: (key, value) => { store[key] = String(value) },
    },
    addEventListener() {},
    removeEventListener() {},
    performance: { now: () => 0, mark() {} },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
  }
  window.document = document
  const React = makeReact()
  const fetches = []
  const fetch = function (url, init) {
    fetches.push({ url: url, init: init })
    // Minimal Response shape used by the bundle (`readJsonPayload` / markSeen).
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: () => Promise.resolve({ ok: true, rows: [], summary: null }),
    })
  }
  const sandbox = {
    window,
    document,
    React,
    console,
    fetch: fetch,
    navigator: { userAgent: 'node' },
    // Browser globals the bundle uses to build OpenCode deep links (`btoa` +
    // `TextEncoder` base64url); without them `boardServerUrl` cannot be unit
    // tested at all, and a missing `btoa` would only show up in the browser.
    btoa: (text) => Buffer.from(String(text), 'binary').toString('base64'),
    TextEncoder: TextEncoder,
    performance: window.performance,
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
    setInterval: window.setInterval,
    clearInterval: window.clearInterval,
  }
  sandbox.globalThis = sandbox
  let loaded = null
  window.__ModuleLoader__ = { load: (mod) => { loaded = mod } }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)

  const registered = {}
  const exports = loaded.factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  })
  exports.apply({
    slots: {
      inject: (name, fn) => fn(),
      register: (options, component) => {
        registered[options.name + (options.id ? '#' + options.id : '')] = component
        return () => {}
      },
    },
    effect: (fn) => { fn() },
    get: () => undefined,
  })
  return { registered, React, exports, fetches }
}

function renderTree(React, node, depth = 0) {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map((child) => renderTree(React, child, depth + 1))
  if (typeof node.type === 'function') {
    React.reset()
    return renderTree(React, node.type(node.props || {}), depth + 1)
  }
  const children = node.props === undefined ? undefined : node.props.children
  if (children === undefined || depth > 80) return node
  return { type: node.type, props: { ...node.props, children: renderTree(React, children, depth + 1) } }
}

const SUBJECT = { kind: 'bundle', pkg: { name: 'dsh-opencode-client' } }

/** Depth-first search for one rendered node matching a predicate. */
function findNode(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, predicate)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (predicate(node)) return node
  const children = node.props === undefined ? undefined : node.props.children
  if (children === undefined) return undefined
  return findNode(children, predicate)
}

test('the About block copies diagnostics without throwing when clicked', function () {
  const { registered, React } = loadClient()
  const detail = { kind: 'bundle', pkg: { name: 'dsh-opencode-client', version: '2.3.1' } }
  React.reset()
  const tree = renderTree(React, registered['plugins.detail.section#opencode-client']({ subject: detail }))
  const button = findNode(tree, function (node) {
    return node.type === 'button' && node.props !== undefined && node.props.children === '复制诊断信息'
  })
  assert.ok(button, 'the About block must render the copy-diagnostics button')
  // The clipboard is unavailable in this sandbox, so the handler takes its legacy
  // fallback and then reveals the text; it must never throw on a click.
  assert.doesNotThrow(function () { button.props.onClick() })
})


test('every registered surface renders while its data is still loading', () => {
  const { registered, React } = loadClient()
  const names = Object.keys(registered).sort()
  assert.deepEqual(names, [
    'main',
    'plugins.detail.section#opencode-client',
    'shell.overlay#opencode-attention',
    'sidebar.panellist#opencode-client',
  ])
  for (const name of names) {
    React.reset()
    const tree = renderTree(React, registered[name]({ subject: SUBJECT, id: 'opencode-client' }))
    assert.doesNotThrow(() => JSON.stringify(tree), name + ' must be renderable')
  }
})

test('the settings section keeps the remote form when /board and /usage are still loading', () => {
  const { registered, React } = loadClient()
  React.reset()
  const tree = renderTree(React, registered['plugins.detail.section#opencode-client']({ subject: SUBJECT }))
  const flat = JSON.stringify(tree)
  // The manager-side form is the only way to add/remove remotes: if an async
  // block throws before it, the whole section disappears.
  assert.match(flat, /添加远端/)
  assert.match(flat, /测试连接/)
  assert.match(flat, /保存/)
  // The remote list is still loading here; the editable row itself is asserted
  // statically in scripts/check.mjs (edit buttons live in the loaded list).
})

test('the settings surface exposes the delegation model policy editor', () => {
  const { registered, React } = loadClient()
  React.reset()
  const flat = JSON.stringify(renderTree(React, registered['plugins.detail.section#opencode-client']({ subject: SUBJECT })))
  assert.match(flat, /委派模型白名单/)
  assert.match(flat, /一行一个 provider\/model\[#variant\]/)
  assert.match(flat, /保存白名单/)
  // Per-server modes are the reason this page shows them: "why is this machine
  // different" must be answerable next to the editor.
  assert.match(flat, /继承整机|本机自定义|本机不受限|不限制/)
})

test('the settings About block is static identity only, with no upgrade check', () => {
  const { registered, React, fetches } = loadClient()
  const detail = { kind: 'bundle', pkg: { name: 'dsh-opencode-client', version: '2.3.0' } }
  React.reset()
  const flat = JSON.stringify(renderTree(React, registered['plugins.detail.section#opencode-client']({ subject: detail })))
  // The static facts the user still needs: plugin name, installed version, repo.
  assert.match(flat, /关于 dsh-opencode-client/)
  assert.match(flat, /v2\.3\.0/)
  assert.match(flat, /https:\/\/github\.com\/yhuan416\/dsh-opencode-client/)
  // Feedback entries: bugs to the issue forms, suggestions to Discussions, and
  // one paste-ready diagnostics block for either.
  assert.match(flat, /https:\/\/github\.com\/yhuan416\/dsh-opencode-client\/issues\/new\/choose/)
  assert.match(flat, /https:\/\/github\.com\/yhuan416\/dsh-opencode-client\/discussions/)
  assert.match(flat, /复制诊断信息/)
  // Updates are delegated to the Host: the block says where they live.
  assert.match(flat, /插件管理器的「版本 \/ 更新」入口/)
  // The plugin's own check is gone (copy, status, recheck button and retry).
  assert.doesNotMatch(flat, /重新检查/)
  assert.doesNotMatch(flat, /可更新到|已是最新版本|无法检查更新|检查中…/)
  // Rendering must not trigger the removed release/upgrade requests either.
  assert.equal(fetches.filter(function (item) { return /\/about|\/upgrade/.test(item.url) }).length, 0)
})

test('the settings About block still renders without a reported version', () => {
  const { registered, React } = loadClient()
  React.reset()
  // The Host may omit `version` for an unavailable package; the block must not
  // throw and must still show the name and repository.
  const flat = JSON.stringify(renderTree(React, registered['plugins.detail.section#opencode-client']({ subject: SUBJECT })))
  assert.match(flat, /关于 dsh-opencode-client/)
  assert.match(flat, /https:\/\/github\.com\/yhuan416\/dsh-opencode-client/)
  // Feedback entries: bugs to the issue forms, suggestions to Discussions, and
  // one paste-ready diagnostics block for either.
  assert.match(flat, /https:\/\/github\.com\/yhuan416\/dsh-opencode-client\/issues\/new\/choose/)
  assert.match(flat, /https:\/\/github\.com\/yhuan416\/dsh-opencode-client\/discussions/)
  assert.match(flat, /复制诊断信息/)
  assert.doesNotMatch(flat, /"vundefined"|vundefined/)
})

test('the board page renders its first-frame skeleton before /board lands', () => {
  const { registered, React } = loadClient()
  React.reset()
  const flat = JSON.stringify(renderTree(React, registered['main']({})))
  assert.match(flat, /OpenCode 会话/)
  assert.match(flat, /洞察/)
  // The ledger (header + its collapsed 5 rows) gets its own placeholder: it
  // lands from a second poll and used to push every section below it down.
  assert.match(flat, /委派台账/, 'the first frame reserves the delegation ledger block')
  assert.doesNotMatch(flat, /正在采集会话状态/)
})

test('the board skeleton reserves the empty delegation-ledger height on a cold visit', () => {
  const { exports } = loadClient()
  const tree = exports.__test.boardDelegationSkeleton()
  const flat = JSON.stringify(tree)
  assert.match(flat, /委派台账/)
  // No remembered rows: the real ledger renders its one-line empty state, so the
  // skeleton must reserve exactly that (no five-row block that later collapses).
  assert.match(flat, /sk-del-empty/)
  assert.doesNotMatch(flat, /sk-del-0/)
})

test('the board skeleton remembers the collapsed delegation ledger row count', () => {
  const { exports } = loadClient({ 'dsh-opencode-ledger-rows': '3' })
  const flat = JSON.stringify(exports.__test.boardDelegationSkeleton())
  assert.match(flat, /委派台账/)
  assert.equal((flat.match(/sk-del-\d/g) || []).length, 3, 'three remembered rows are reserved')
  assert.doesNotMatch(flat, /sk-del-empty/)
})

test('the ledger loading body matches the remembered shape while /delegations is still loading', () => {
  const { registered, React, exports } = loadClient()
  const now = Date.now()
  // /board has landed, the ledger poll has not. No remembered rows (a process
  // that never delegated) must reserve the one-line empty state, not five rows
  // that later collapse.
  exports.__test.boardWatch.publish({
    value: {
      at: now,
      servers: [],
      needsMe: [], unseen: [], running: [], background: [], unknown: [], idle: [],
      idleCount: 0, unseenCount: 0,
    },
    error: null,
    lastPollAt: now,
  })
  try {
    React.reset()
    const flat = JSON.stringify(renderTree(React, registered.main({ subject: SUBJECT })))
    assert.match(flat, /委派台账/)
    assert.match(flat, /sk-ledger-empty/, 'loading reserves the empty-tier height when nothing was remembered')
    assert.equal((flat.match(/sk-ledger-\d/g) || []).length, 0, 'no hardcoded five-row block')
    assert.doesNotMatch(flat, /读取委派台账…/)
  } finally {
    exports.__test.boardWatch.publish({ value: null, error: null, lastPollAt: 0 })
  }
})

test('the ledger loading body reserves the remembered row count', () => {
  const { registered, React, exports } = loadClient({ 'dsh-opencode-ledger-rows': '3' })
  const now = Date.now()
  exports.__test.boardWatch.publish({
    value: { at: now, servers: [], needsMe: [], unseen: [], running: [], background: [], unknown: [], idle: [], idleCount: 0, unseenCount: 0 },
    error: null,
    lastPollAt: now,
  })
  try {
    React.reset()
    const flat = JSON.stringify(renderTree(React, registered.main({ subject: SUBJECT })))
    assert.equal((flat.match(/sk-ledger-\d/g) || []).length, 3, 'the remembered three rows are reserved while loading')
  } finally {
    exports.__test.boardWatch.publish({ value: null, error: null, lastPollAt: 0 })
  }
})

test('the first-frame skeleton and the board-arrived/ledger-pending frame reserve the same height', () => {
  const { registered, React, exports } = loadClient({ 'dsh-opencode-ledger-rows': '3' })
  const now = Date.now()
  // First frame: /board has not landed yet (boardSkeleton).
  React.reset()
  const skeletonFlat = JSON.stringify(renderTree(React, registered.main({ subject: SUBJECT })))
  assert.equal((skeletonFlat.match(/sk-del-\d/g) || []).length, 3, 'first frame reserves the remembered three rows')
  // Landing frame: /board is here, /delegations is not. Same remembered tier.
  exports.__test.boardWatch.publish({
    value: { at: now, servers: [], needsMe: [], unseen: [], running: [], background: [], unknown: [], idle: [], idleCount: 0, unseenCount: 0 },
    error: null,
    lastPollAt: now,
  })
  try {
    React.reset()
    const landingFlat = JSON.stringify(renderTree(React, registered.main({ subject: SUBJECT })))
    assert.equal((landingFlat.match(/sk-ledger-\d/g) || []).length, 3, 'landing frame reserves the same three rows')
    // Body minHeight is identical (3 rows x 18px + 2 x 4px gap = 62px) in both.
    assert.match(skeletonFlat, /"minHeight":"62px"/)
    assert.match(landingFlat, /"minHeight":"62px"/)
    // Header height is shared too (20px) so the refresh button cannot shift it.
    assert.match(skeletonFlat, /"height":"20px"/)
  } finally {
    exports.__test.boardWatch.publish({ value: null, error: null, lastPollAt: 0 })
  }
})

test('markSeen skips a missing server id instead of sending a body the host rejects', () => {
  const { exports, fetches } = loadClient()
  exports.__test.markSeen(undefined, 'ses_1', 123)
  exports.__test.markSeen('', 'ses_1', 123)
  assert.equal(fetches.length, 0, 'no request may go out without a server id')
  exports.__test.markSeen('n100', 'ses_1', 123)
  assert.equal(fetches.length, 1)
  assert.match(fetches[0].url, /\/api\/opencode-client\/seen/)
  assert.equal(JSON.parse(fetches[0].init.body).server, 'n100')
})

test('a scheduled retry re-runs the request function via schedulerSoon, even while one is in flight', async () => {
  const { exports } = loadClient()
  let calls = 0
  let release
  exports.__test.schedulerEvery('retry-probe', {
    intervalMs: 3600000,
    run: function () {
      calls += 1
      return new Promise(function (resolve) { release = resolve })
    },
  })
  exports.__test.schedulerSoon('retry-probe')
  assert.equal(calls, 1, 'schedulerSoon starts the request immediately')
  // A retry clicked while the request is in flight is deferred, not dropped.
  exports.__test.schedulerSoon('retry-probe')
  release()
  // Flush the promise/finish microtask chain (the second run intentionally never
  // resolves, so this stays timer-free).
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
  assert.equal(calls, 2, 'the pending retry runs after the in-flight request settles')
})

test('a scheduler task replaced while running never executes its stale closure again', async () => {
  const { exports } = loadClient()
  let oldCalls = 0
  let release
  exports.__test.schedulerEvery('replace-probe', {
    intervalMs: 3600000,
    run: function () { oldCalls += 1; return new Promise(function (resolve) { release = resolve }) },
  })
  exports.__test.schedulerSoon('replace-probe')
  assert.equal(oldCalls, 1)
  // Queue a retry on the old task, then replace the key while it is in flight.
  exports.__test.schedulerSoon('replace-probe')
  let newCalls = 0
  exports.__test.schedulerEvery('replace-probe', {
    intervalMs: 3600000,
    delayMs: 3600000,
    run: function () { newCalls += 1; return Promise.resolve() },
  })
  release()
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
  assert.equal(oldCalls, 1, 'the disposed task did not run its stale closure')
  exports.__test.schedulerSoon('replace-probe')
  assert.equal(newCalls, 1, 'the replacement task is the one that runs')
})

test('a stopped scheduler task drops a queued retry instead of running after settle', async () => {
  const { exports } = loadClient()
  let calls = 0
  let release
  const stop = exports.__test.schedulerEvery('stop-probe', {
    intervalMs: 3600000,
    run: function () { calls += 1; return new Promise(function (resolve) { release = resolve }) },
  })
  exports.__test.schedulerSoon('stop-probe')
  exports.__test.schedulerSoon('stop-probe')
  stop()
  release()
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
  assert.equal(calls, 1, 'the queued retry on a stopped task is dropped')
})

test('a failed /usage renders a failure state with a working retry on the server card', () => {
  const { exports } = loadClient()
  let retries = 0
  const tree = exports.__test.serverOverview(
    { id: 'n100', label: 'n100', url: 'http://127.0.0.1:4096', live: true, sessions: 1, running: 0, background: 0, pending: 0 },
    null,
    function () {},
    'HTTP 500 用量读取失败',
    function () { retries += 1 },
  )
  const flat = JSON.stringify(tree)
  assert.match(flat, /用量读取失败/)
  assert.match(flat, /HTTP 500 用量读取失败/, 'the host reason is kept as the title')
  assert.match(flat, /重试/)
  const retry = findNodeWithChild(tree, '重试')
  assert.ok(retry !== null)
  retry.props.onClick({ stopPropagation() {} })
  assert.equal(retries, 1, 'the retry button re-requests /usage')
})

test('a failed /usage refresh with data present uses the reserved 16px row instead of growing the card', () => {
  const { exports } = loadClient()
  let retries = 0
  const usage = { servers: [{ id: 'n100', supported: true, tokens: { input: 10, output: 5 }, cost: 0.12, models: [{ model: 'p/m', cost: 0.12 }] }] }
  const tree = exports.__test.serverOverview(
    { id: 'n100', label: 'n100', url: 'http://127.0.0.1:4096', live: true, sessions: 1, running: 0, background: 0, pending: 0 },
    usage,
    function () {},
    'HTTP 500 用量读取失败',
    function () { retries += 1 },
  )
  const flat = JSON.stringify(tree)
  assert.match(flat, /用量刷新失败/)
  assert.match(flat, /重试/)
  assert.doesNotMatch(flat, /用量读取失败，稍后自动重试/, 'a stale refresh must not claim there is no usage at all')
  const retry = findNodeWithChild(tree, '重试')
  assert.ok(retry !== null)
  retry.props.onClick({ stopPropagation() {} })
  assert.equal(retries, 1)
})

test('the server card opens that remote page instead of filtering the board', () => {
  const { exports } = loadClient()
  let opened = 0
  const tree = exports.__test.serverOverview(
    { id: 'n100', label: 'n100', url: 'http://127.0.0.1:4096', live: true, sessions: 1, running: 0, background: 0, pending: 0 },
    null,
    function () { opened += 1 },
    null,
    function () {},
  )
  assert.match(JSON.stringify(tree), /点击打开「n100」的 OpenCode 页面/)
  tree.props.onClick()
  assert.equal(opened, 1, 'the card hands the click to the open handler')
})

test('boardServerUrl targets the remote web UI root, not a per-server route', () => {
  const { exports } = loadClient()
  // v2's web router has no `/server/<key>/` route (it throws "Unrecognised
  // route!"); the origin is what identifies the remote, so the root is the page.
  assert.equal(exports.__test.boardServerUrl({ url: 'http://127.0.0.1:4096/' }), 'http://127.0.0.1:4096')
  assert.equal(exports.__test.boardServerUrl({ url: 'http://127.0.0.1:4096' }), 'http://127.0.0.1:4096')
  assert.equal(exports.__test.boardServerUrl({ url: '' }), null)
  assert.equal(exports.__test.boardServerUrl(null), null)
})

test('failed /insights, /insights/skills and /insights/activity render failure states with retries', () => {
  const { exports } = loadClient()
  const calls = []
  const tree = exports.__test.insightSection(
    null, 7, function () {}, null, false, null, 'tokens', function () {},
    {
      insightsError: 'HTTP 500 洞察',
      skillsError: 'HTTP 500 技能',
      activityError: 'HTTP 500 活跃度',
      onRetryInsights: function () { calls.push('insights') },
      onRetrySkills: function () { calls.push('skills') },
      onRetryActivity: function () { calls.push('activity') },
    },
  )
  const flat = JSON.stringify(tree)
  assert.match(flat, /洞察读取失败：HTTP 500 洞察/)
  assert.match(flat, /技能明细读取失败：HTTP 500 技能/)
  assert.match(flat, /活跃度读取失败：HTTP 500 活跃度/)
  // Every failed block offers a retry, and the buttons are wired to the loader.
  assert.ok((flat.match(/重试/g) || []).length >= 3, 'each failed panel shows a retry')
  const retries = []
  ;(function collect(node) {
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(collect); return }
    if (node.props !== undefined && node.props !== null) {
      if (node.props.children === '重试' && typeof node.props.onClick === 'function') retries.push(node.props.onClick)
      collect(node.props.children)
    }
  })(tree)
  assert.ok(retries.length >= 3)
  for (const click of retries) click()
  assert.ok(calls.length >= 3, 'retry callbacks reach the scheduled loaders')
})

test('a truncated board listing is called out on the server card and page', () => {
  const { registered, React, exports } = loadClient()
  const now = Date.now()
  exports.__test.boardWatch.publish({
    value: {
      at: now,
      sessionLimit: 1500,
      servers: [
        { id: 'n100', label: 'n100', live: true, sessions: 1500, running: 0, background: 0, pending: 0, truncated: true },
        { id: 'e5', label: 'e5', live: true, sessions: 120, running: 0, background: 0, pending: 0, truncated: true, limitReason: 'pages' },
      ],
      needsMe: [], unseen: [], running: [], background: [], unknown: [], idle: [], idleCount: 0, unseenCount: 0,
    },
    error: null,
    lastPollAt: now,
  })
  try {
    React.reset()
    const flat = JSON.stringify(renderTree(React, registered.main({ subject: SUBJECT })))
    assert.match(flat, /1500 会话（截断）/, 'the server card marks its session count')
    assert.match(flat, /会话列表已截断/, 'the page says the listing is incomplete')
    assert.match(flat, /每台最多 1500 行/, 'the cap comes from the payload, not a client literal')
    // A clamped tiny-page server binds the request cap before the row cap; the
    // banner must print the rows actually aggregated, not the ceiling.
    assert.match(flat, /当前显示 n100 1500 行、e5 120 行/, 'the real per-server row counts are shown')
  } finally {
    exports.__test.boardWatch.publish({ value: null, error: null, lastPollAt: 0 })
  }
})

test('a server without the archived filter is called out on the board page', () => {
  // P2-5: the route already sent `archivedFilter:'unsupported'`, but the client
  // never rendered it, so the default view silently mixed archived sessions in.
  const { registered, React, exports } = loadClient()
  const now = Date.now()
  exports.__test.boardWatch.publish({
    value: {
      at: now,
      sessionLimit: 1500,
      servers: [{ id: 'n100', label: 'n100', live: true, sessions: 12, running: 0, background: 0, pending: 0, archivedFilter: 'unsupported' }],
      needsMe: [], unseen: [], running: [], background: [], unknown: [], idle: [], idleCount: 0, unseenCount: 0,
    },
    error: null,
    lastPollAt: now,
  })
  try {
    React.reset()
    const flat = JSON.stringify(renderTree(React, registered.main({ subject: SUBJECT })))
    assert.match(flat, /归档过滤不受支持：n100/, 'the server is named in the page hint')
    assert.match(flat, /默认视图可能包含已归档会话/, 'the user is told what the fallback means')
  } finally {
    exports.__test.boardWatch.publish({ value: null, error: null, lastPollAt: 0 })
  }
})

test('the board dedupe key ignores server clocks but keeps content changes', () => {
  const { exports } = loadClient()
  const key = exports.__test.boardSerializationKey
  const base = { ok: true, at: 100, servers: [{ id: 'n100', probe: { version: '2.4.2', at: 1 }, sessions: 2 }], needsMe: [] }
  const later = JSON.parse(JSON.stringify(base))
  later.at = 999
  later.servers[0].probe.at = 999
  assert.equal(key(later), key(base), 'a clock-only poll must not re-render the board')
  const changed = JSON.parse(JSON.stringify(base))
  changed.servers[0].sessions = 3
  assert.notEqual(key(changed), key(base), 'a real content change must re-render')
})

function findNodeWithChild(node, child) {
  if (node === null || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findNodeWithChild(item, child)
      if (hit !== null) return hit
    }
    return null
  }
  if (node.props !== undefined && node.props !== null && node.props.children === child) return node
  return findNodeWithChild(node.props === undefined ? null : node.props.children, child)
}

test('a failed first /board renders a failure state whose retry re-polls', () => {
  const { registered, React, exports } = loadClient()
  const boardWatch = exports.__test.boardWatch
  const originalRefresh = boardWatch.refresh
  let refreshes = 0
  boardWatch.refresh = function () { refreshes += 1 }
  try {
    // Exercise the real failure entry point (message truncation/dedupe included),
    // not a hand-written state publish.
    boardWatch.fail(new Error('HTTP 500 读取看板失败'))
    React.reset()
    const tree = renderTree(React, registered.main({ subject: SUBJECT }))
    const flat = JSON.stringify(tree)
    assert.match(flat, /看板读取失败/)
    assert.match(flat, /HTTP 500 读取看板失败/, 'the host reason must surface, not a generic line')
    const retry = findNodeWithChild(tree, '重试')
    assert.ok(retry !== null, 'the failure state renders a retry button')
    retry.props.onClick()
    assert.equal(refreshes, 1, 'retry actually re-polls')
  } finally {
    boardWatch.refresh = originalRefresh
    boardWatch.publish({ value: null, error: null, lastPollAt: 0 })
  }
})

test('a failed poll keeps the last board value and re-notifies only on a new reason', () => {
  const { exports } = loadClient()
  const boardWatch = exports.__test.boardWatch
  const value = { ok: true, at: 1, servers: [], needsMe: [] }
  boardWatch.publish({ value: value, error: null, lastPollAt: 1 })
  boardWatch.fail(new Error('boom'))
  assert.equal(boardWatch.state.error, 'boom')
  assert.equal(boardWatch.state.value, value, 'the board keeps showing the last good payload')
  const first = boardWatch.state
  boardWatch.fail(new Error('boom'))
  assert.equal(boardWatch.state, first, 'the same failure must not re-notify subscribers')
  boardWatch.publish({ value: null, error: null, lastPollAt: 0 })
})

test('the delegation index joins ledger rows by server and session', () => {
  const { exports } = loadClient()
  const index = exports.__test.delegationIndex([
    { id: 1, server: 'n100', sessionId: 'ses_a', status: 'ok' },
    { id: 2, server: 'e5', sessionId: 'ses_a', status: 'failed' },
    { id: 3, server: 'n100', sessionId: null },
    null,
  ])
  assert.equal(index.size, 2, 'the same session id on another server is a different run')
  assert.equal(index.get('n100\u0000ses_a').id, 1)
  assert.equal(index.get('e5\u0000ses_a').status, 'failed')
})

test('the delegation index keeps the newest run for a continued session', () => {
  const { exports } = loadClient()
  const older = { id: 1, server: 'n100', sessionId: 'ses_a', status: 'ok', startedAt: 100, durationMs: 1000 }
  const newer = { id: 2, server: 'n100', sessionId: 'ses_a', status: 'running', startedAt: 200, durationMs: null }
  // The ledger is newest-first, but stay correct even if a caller reverses it.
  assert.equal(exports.__test.delegationIndex([newer, older]).get('n100\u0000ses_a').id, 2)
  assert.equal(exports.__test.delegationIndex([older, newer]).get('n100\u0000ses_a').id, 2)
  // Same millisecond: the higher row id is the later run.
  const sameA = { id: 10, server: 'n100', sessionId: 'ses_b', status: 'ok', startedAt: 500 }
  const sameB = { id: 11, server: 'n100', sessionId: 'ses_b', status: 'running', startedAt: 500 }
  assert.equal(exports.__test.delegationIndex([sameA, sameB]).get('n100\u0000ses_b').id, 11)
  assert.equal(exports.__test.delegationIndex([sameB, sameA]).get('n100\u0000ses_b').id, 11)
})

test('the ledger dedupe key ignores an unchanged re-fetch and notices status changes', () => {
  const { exports } = loadClient()
  const key = exports.__test.delegationSerializationKey
  const row = { id: 1, server: 'n100', sessionId: 'ses_a', status: 'running', task: 'work' }
  const summary = { total: 1, ok: 0, failed: 0, aborted: 0, running: 1 }
  const first = key({ rows: [row], summary: summary })
  assert.equal(key({ rows: [row], summary: summary }), first, 'a new object with the same content must not re-render')
  const done = Object.assign({}, row, { status: 'ok' })
  assert.notEqual(key({ rows: [done], summary: summary }), first, 'a status change must re-render')
})

test('the board badges delegated sessions and renders the in-memory ledger panel', () => {
  const { registered, React, exports } = loadClient()
  const now = Date.now()
  const ledgerRow = {
    id: 7, kind: 'subagent', server: 'n100', sessionId: 'ses_del', status: 'ok',
    durationMs: 12345, model: 'xai/grok-4.7#high', parent: 'parent_1',
    startedAt: now - 20000, endedAt: now - 7000, cost: 0.12,
    tokens: { input: 10, output: 2 }, task: 'review the diff',
    error: null, errorName: null, errorCode: null,
  }
  exports.__test.ledgerWatch.publish({
    value: { rows: [ledgerRow], summary: { total: 1, ok: 1, failed: 0, aborted: 0, running: 0 } },
    error: null,
    lastPollAt: now,
  })
  exports.__test.boardWatch.publish({
    value: {
      at: now,
      servers: [{ id: 'n100', label: 'n100', url: 'http://127.0.0.1:4096', live: true, probe: { at: now }, sse: { state: 'open' }, pending: 0 }],
      needsMe: [], unseen: [], background: [], unknown: [], idle: [],
      running: [{ serverId: 'n100', sessionId: 'ses_del', title: 'delegated session', directory: '/tmp', status: 'running', since: now - 5000, updatedAt: now - 5000 }],
      idleCount: 0,
      unseenCount: 0,
    },
    error: null,
    lastPollAt: now,
  })
  try {
    React.reset()
    const flat = JSON.stringify(renderTree(React, registered.main({ subject: SUBJECT })))
    assert.match(flat, /委派台账/, 'the ledger panel is rendered on the board')
    assert.match(flat, /仅本进程/, 'the panel says the ledger is process-local')
    assert.match(flat, /dsh 委派 · subagent/, 'the session card carries the delegated chip tooltip')
  } finally {
    exports.__test.boardWatch.publish({ value: null, error: null, lastPollAt: 0 })
    exports.__test.ledgerWatch.publish({ value: null, error: null, lastPollAt: 0 })
  }
})

test('the ledger panel reports a failed read instead of an endless loading line', () => {
  const { registered, React, exports } = loadClient()
  const now = Date.now()
  exports.__test.ledgerWatch.publish({ value: null, error: 'HTTP 500', lastPollAt: 0 })
  exports.__test.boardWatch.publish({
    value: { at: now, servers: [], needsMe: [], unseen: [], running: [], background: [], unknown: [], idle: [], idleCount: 0, unseenCount: 0 },
    error: null,
    lastPollAt: now,
  })
  try {
    React.reset()
    const flat = JSON.stringify(renderTree(React, registered.main({ subject: SUBJECT })))
    assert.match(flat, /读取委派台账失败：HTTP 500/)
    assert.match(flat, /刷新/, 'the panel offers a retry')
    // The retry must actually re-poll, not just render a label.
    let refreshes = 0
    const originalRefresh = exports.__test.ledgerWatch.refresh
    exports.__test.ledgerWatch.refresh = function () { refreshes += 1 }
    try {
      React.reset()
      const tree = renderTree(React, registered.main({ subject: SUBJECT }))
      const retry = findNodeWithChild(tree, '刷新')
      assert.ok(retry !== null, 'retry button is rendered')
      retry.props.onClick()
      assert.equal(refreshes, 1, 'clicking retry re-polls the ledger')
    } finally {
      exports.__test.ledgerWatch.refresh = originalRefresh
    }
  } finally {
    exports.__test.boardWatch.publish({ value: null, error: null, lastPollAt: 0 })
    exports.__test.ledgerWatch.publish({ value: null, error: null, lastPollAt: 0 })
  }
})

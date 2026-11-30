/**
 * Offline tests for the About block's data path: package identity, repository
 * URL normalization, the npm-registry version lookup and cache, the status
 * wording, and the route payload. No network: every lookup takes a fake `fetch`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  readPackageInfo, repositoryWebUrl, githubSlug, parseDistTags, releaseUrlFor,
  fetchLatestRelease, latestRelease, resetLatestReleaseCache, latestState, createAbout,
} from '../lib/about.js'

const DIST_TAGS = { latest: '1.2.0', beta: '1.3.0-rc.1', old: '0.9.0' }

/** A fetch that answers per URL suffix and counts its calls. */
function fakeFetch(routes) {
  const calls = []
  const impl = function (url) {
    calls.push(String(url))
    for (const [suffix, answer] of Object.entries(routes)) {
      if (String(url).endsWith(suffix)) {
        if (answer instanceof Error) return Promise.reject(answer)
        return Promise.resolve(answer)
      }
    }
    return Promise.resolve({ ok: false, status: 500, json: function () { return Promise.resolve({}) } })
  }
  impl.calls = calls
  return impl
}

function jsonResponse(status, value) {
  return { ok: status >= 200 && status < 300, status: status, json: function () { return Promise.resolve(value) } }
}

test('readPackageInfo reads this package identity', function () {
  const info = readPackageInfo()
  assert.equal(info.name, 'dsh-opencode-client')
  assert.match(info.version, /^\d+\.\d+\.\d+/)
  assert.equal(info.repository, 'https://github.com/yhuan416/dsh-opencode-client')
  assert.equal(info.license, 'MIT')
})

test('repositoryWebUrl normalizes every manifest form', function () {
  const expected = 'https://github.com/yhuan416/dsh-opencode-client'
  assert.equal(repositoryWebUrl('git+https://github.com/yhuan416/dsh-opencode-client.git'), expected)
  assert.equal(repositoryWebUrl('https://github.com/yhuan416/dsh-opencode-client.git'), expected)
  assert.equal(repositoryWebUrl('git@github.com:yhuan416/dsh-opencode-client.git'), expected)
  assert.equal(repositoryWebUrl('ssh://git@github.com/yhuan416/dsh-opencode-client.git'), expected)
  assert.equal(repositoryWebUrl({ type: 'git', url: expected }), expected)
  assert.equal(repositoryWebUrl(''), undefined)
  assert.equal(repositoryWebUrl(undefined), undefined)
  assert.equal(repositoryWebUrl('not a url'), undefined)
  // A fragment, query or trailing slash must not leak into the API slug.
  assert.equal(repositoryWebUrl('https://github.com/a/b.git#main'), 'https://github.com/a/b')
  assert.equal(repositoryWebUrl('https://github.com/a/b/?tab=readme'), 'https://github.com/a/b')
  assert.equal(repositoryWebUrl('https://github.com/a/b/'), 'https://github.com/a/b')
})

test('githubSlug only resolves github.com URLs', function () {
  assert.equal(githubSlug('https://github.com/yhuan416/dsh-opencode-client'), 'yhuan416/dsh-opencode-client')
  assert.equal(githubSlug('https://github.com/yhuan416/dsh-opencode-client.git'), 'yhuan416/dsh-opencode-client')
  assert.equal(githubSlug('https://gitlab.com/owner/repo'), undefined)
  assert.equal(githubSlug(undefined), undefined)
})

test('parseDistTags reads and normalizes the latest dist-tag', function () {
  assert.equal(parseDistTags(DIST_TAGS), '1.2.0')
  assert.equal(parseDistTags({ latest: 'v1.2.0-rc.1' }), '1.2.0-rc.1')
  // Build metadata never affects precedence; compareVersions() cannot order it.
  assert.equal(parseDistTags({ latest: '1.2.4+build.5' }), '1.2.4')
  assert.equal(parseDistTags({ latest: 'nightly' }), undefined)
  assert.equal(parseDistTags({}), undefined)
  assert.equal(parseDistTags(null), undefined)
  assert.equal(parseDistTags([]), undefined)
})

test('releaseUrlFor prefers the GitHub release page and falls back to npm', function () {
  assert.equal(
    releaseUrlFor('https://github.com/yhuan416/dsh-opencode-client', 'dsh-opencode-client', '1.2.0'),
    'https://github.com/yhuan416/dsh-opencode-client/releases/tag/v1.2.0',
  )
  assert.equal(
    releaseUrlFor('https://gitlab.com/owner/repo', 'dsh-opencode-client', '1.2.0'),
    'https://www.npmjs.com/package/dsh-opencode-client/v/1.2.0',
  )
  assert.equal(
    releaseUrlFor(undefined, 'dsh-opencode-client', '1.2.0'),
    'https://www.npmjs.com/package/dsh-opencode-client/v/1.2.0',
  )
})

test('fetchLatestRelease reads npm dist-tags.latest', async function () {
  const fetchImpl = fakeFetch({ '/dist-tags': jsonResponse(200, DIST_TAGS) })
  const value = await fetchLatestRelease({ name: 'dsh-opencode-client', repository: 'https://github.com/yhuan416/dsh-opencode-client', fetchImpl: fetchImpl, timeoutMs: 1000 })
  assert.equal(value.ok, true)
  assert.equal(value.version, '1.2.0')
  assert.equal(value.url, 'https://github.com/yhuan416/dsh-opencode-client/releases/tag/v1.2.0')
  assert.equal(typeof value.checkedAt, 'number')
  assert.equal(fetchImpl.calls.length, 1)
  assert.match(String(fetchImpl.calls[0]), /registry\.npmjs\.org\/-\/package\/dsh-opencode-client\/dist-tags/)
})

test('fetchLatestRelease links the npm page for a non-GitHub repository', async function () {
  const fetchImpl = fakeFetch({ '/dist-tags': jsonResponse(200, DIST_TAGS) })
  const value = await fetchLatestRelease({ name: 'dsh-opencode-client', repository: 'https://gitlab.com/owner/repo', fetchImpl: fetchImpl })
  assert.equal(value.ok, true)
  assert.equal(value.url, 'https://www.npmjs.com/package/dsh-opencode-client/v/1.2.0')
})

test('fetchLatestRelease degrades instead of throwing', async function () {
  const base = { name: 'dsh-opencode-client', repository: 'https://github.com/yhuan416/dsh-opencode-client' }
  const failed = await fetchLatestRelease(Object.assign({}, base, { fetchImpl: fakeFetch({ '/dist-tags': jsonResponse(500, {}) }) }))
  assert.equal(failed.ok, false)
  assert.match(failed.error, /500/)

  const offline = await fetchLatestRelease(Object.assign({}, base, { fetchImpl: fakeFetch({ '/dist-tags': new Error('getaddrinfo ENOTFOUND registry.npmjs.org') }) }))
  assert.equal(offline.ok, false)
  assert.match(offline.error, /无法连接 npm registry/)

  const limited = await fetchLatestRelease(Object.assign({}, base, { fetchImpl: fakeFetch({ '/dist-tags': jsonResponse(429, {}) }) }))
  assert.equal(limited.ok, false)
  assert.match(limited.error, /限流/)

  const missing = await fetchLatestRelease(Object.assign({}, base, { fetchImpl: fakeFetch({ '/dist-tags': jsonResponse(404, {}) }) }))
  assert.equal(missing.ok, false)
  assert.match(missing.error, /找不到这个包/)

  const unreadable = await fetchLatestRelease(Object.assign({}, base, { fetchImpl: fakeFetch({ '/dist-tags': jsonResponse(200, {}) }) }))
  assert.equal(unreadable.ok, false)
  assert.match(unreadable.error, /latest 版本/)
})

test('latestRelease caches success for 24 h and failure for 1 h', async function () {
  resetLatestReleaseCache()
  const fetchImpl = fakeFetch({ '/dist-tags': jsonResponse(200, DIST_TAGS) })
  let now = 1_700_000_000_000
  const options = { name: 'dsh-opencode-client', repository: 'https://github.com/yhuan416/dsh-opencode-client', fetchImpl: fetchImpl, now: function () { return now } }
  assert.equal((await latestRelease(options)).ok, true)
  now += 3600_000
  await latestRelease(options)
  assert.equal(fetchImpl.calls.length, 1, 'a second call within the TTL must reuse the cache')
  now += 24 * 3600_000
  await latestRelease(options)
  assert.equal(fetchImpl.calls.length, 2, 'an expired cache must re-check')

  resetLatestReleaseCache()
  const failing = fakeFetch({ '/dist-tags': jsonResponse(502, {}) })
  const failOptions = { name: 'dsh-opencode-client', repository: 'https://github.com/yhuan416/dsh-opencode-client', fetchImpl: failing, now: function () { return now } }
  assert.equal((await latestRelease(failOptions)).ok, false)
  now += 1800_000
  await latestRelease(failOptions)
  assert.equal(failing.calls.length, 1, 'a failure is reused for an hour')
  now += 3600_000
  await latestRelease(failOptions)
  assert.equal(failing.calls.length, 2)
  resetLatestReleaseCache()
})

test('latestState words the three outcomes', function () {
  assert.equal(latestState('1.0.1', { ok: true, version: '1.0.1', checkedAt: 1 }).status, 'latest')
  assert.equal(latestState('1.0.1', { ok: true, version: '1.1.0', checkedAt: 1 }).status, 'update-available')
  assert.equal(latestState('1.0.1', { ok: false, error: 'offline', checkedAt: 1 }).status, 'unavailable')
  // A pre-release sorts before its own release, so it is an update.
  assert.equal(latestState('1.1.0-rc.1', { ok: true, version: '1.1.0', checkedAt: 1 }).status, 'update-available')
  assert.equal(latestState('1.1.0', { ok: true, version: '1.1.0-rc.1', checkedAt: 1 }).status, 'latest')
})

test('createAbout combines package, install and release facts', async function () {
  const about = createAbout({
    packageInfo: { name: 'dsh-opencode-client', version: '1.0.1', repository: 'https://github.com/yhuan416/dsh-opencode-client' },
    releaseSource: function () { return Promise.resolve({ ok: true, version: '1.1.0', url: 'https://github.com/yhuan416/dsh-opencode-client/releases/tag/v1.1.0', checkedAt: 5 }) },
    manager: function () {
      return {
        listBundles: function () {
          return Promise.resolve([
            { name: 'other', source: 'other@1.0.0' },
            { name: 'dsh-opencode-client', source: 'file:/tmp/plugin' },
          ])
        },
      }
    },
  })
  const payload = await about({ refresh: false })
  assert.deepEqual(payload, {
    ok: true,
    plugin: { name: 'dsh-opencode-client', version: '1.0.1', repository: 'https://github.com/yhuan416/dsh-opencode-client' },
    install: { source: 'file:/tmp/plugin', update: null },
    latest: { status: 'update-available', version: '1.1.0', checkedAt: 5, url: 'https://github.com/yhuan416/dsh-opencode-client/releases/tag/v1.1.0' },
  })
})

test('createAbout survives a missing plugin manager and a failing lookup', async function () {
  const about = createAbout({
    packageInfo: { name: 'dsh-opencode-client', version: '1.0.1', repository: 'https://github.com/yhuan416/dsh-opencode-client' },
    releaseSource: function () { return Promise.resolve({ ok: false, error: '无法连接 npm registry', checkedAt: 7 }) },
  })
  const payload = await about()
  assert.equal(payload.ok, true)
  assert.equal(payload.install, undefined)
  assert.equal(payload.latest.status, 'unavailable')
  assert.equal(payload.latest.error, '无法连接 npm registry')
})

test('GET /api/opencode-client/about forwards refresh and returns the payload', async function () {
  const { createRoutes } = await import('../lib/routes.js')
  const seen = []
  const routes = createRoutes({
    servers: [{ id: 'server-a', url: 'http://127.0.0.1:1', label: 'server-a' }],
    delegate: {},
    observation: {},
    board: {},
    config: {},
    normalizeServers: function (list) { return list },
    about: function (request) {
      seen.push(request)
      return Promise.resolve({ ok: true, plugin: { name: 'dsh-opencode-client', version: '1.0.1' }, latest: { status: 'latest', checkedAt: 9 } })
    },
  })
  const route = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/about' })
  assert.ok(route !== undefined)
  const response = await route.fetch(new Request('http://127.0.0.1:3080/api/opencode-client/about?refresh=1'), {})
  assert.equal(response.status, 200)
  assert.deepEqual(seen, [{ refresh: true }])
  const body = await response.json()
  assert.equal(body.plugin.version, '1.0.1')
  assert.equal(body.latest.status, 'latest')

  const plain = await route.fetch(new Request('http://127.0.0.1:3080/api/opencode-client/about'), {})
  assert.equal((await plain.json()).ok, true)
  assert.deepEqual(seen.at(-1), { refresh: false })
})

test('the about route reports its absence instead of failing the profile', async function () {
  const { createRoutes } = await import('../lib/routes.js')
  const routes = createRoutes({ servers: [], delegate: {}, observation: {}, board: {}, config: {}, normalizeServers: function (list) { return list } })
  const route = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/about' })
  const response = await route.fetch(new Request('http://127.0.0.1:3080/api/opencode-client/about'), {})
  assert.equal(response.status, 503)
  assert.equal((await response.json()).ok, false)
})

test('latestRelease joins concurrent cold lookups into one request', async function () {
  resetLatestReleaseCache()
  const fetchImpl = fakeFetch({ '/dist-tags': jsonResponse(200, DIST_TAGS) })
  const options = { name: 'dsh-opencode-client', repository: 'https://github.com/yhuan416/dsh-opencode-client', fetchImpl: fetchImpl }
  const values = await Promise.all([latestRelease(options), latestRelease(options)])
  assert.equal(fetchImpl.calls.length, 1, 'two concurrent callers must share one GitHub request')
  assert.equal(values[0].ok, true)
  assert.equal(values[1].ok, true)
  resetLatestReleaseCache()
})

test('latestRelease force bypasses the cache and keeps the last known version on failure', async function () {
  resetLatestReleaseCache()
  let fail = false
  const fetchImpl = function () {
    return Promise.resolve(fail ? jsonResponse(503, {}) : jsonResponse(200, DIST_TAGS))
  }
  const options = { name: 'dsh-opencode-client', repository: 'https://github.com/yhuan416/dsh-opencode-client', fetchImpl: fetchImpl }
  const first = await latestRelease(options)
  assert.equal(first.ok, true)
  assert.equal(first.version, '1.2.0')
  assert.equal(await latestRelease(options), first, 'the fresh cache answers without a request')
  fail = true
  const failed = await latestRelease(Object.assign({}, options, { force: true }))
  assert.equal(failed.ok, false)
  assert.equal(failed.stale, true)
  assert.equal(failed.version, '1.2.0', 'the last known version survives an outage')
  resetLatestReleaseCache()
})

test('latestState keeps a stale version and rejects an unreadable check', function () {
  const stale = latestState('1.0.1', { ok: false, version: '1.2.0', stale: true, error: '无法连接 npm registry（网络问题）', checkedAt: 4 })
  assert.equal(stale.status, 'unavailable')
  assert.equal(stale.version, '1.2.0')
  assert.equal(stale.stale, true)
  assert.equal(stale.error, '无法连接 npm registry（网络问题）')

  const unreadable = latestState('1.0.1', { ok: true, checkedAt: 5 })
  assert.equal(unreadable.status, 'unavailable')
  assert.match(unreadable.error, /无法检查更新/)
  assert.equal(unreadable.version, undefined)
})

test('createAbout forwards refresh as force and tolerates a broken install lookup', async function () {
  const requests = []
  const about = createAbout({
    packageInfo: { name: 'dsh-opencode-client', version: '1.0.1', repository: 'https://github.com/yhuan416/dsh-opencode-client' },
    releaseSource: function (request) {
      requests.push(request)
      return Promise.resolve({ ok: true, version: '1.0.1', checkedAt: 11 })
    },
    manager: function () { return { listBundles: function () { return Promise.reject(new Error('profile locked')) } } },
  })
  const payload = await about({ refresh: true })
  assert.deepEqual(requests, [{ name: 'dsh-opencode-client', repository: 'https://github.com/yhuan416/dsh-opencode-client', force: true }])
  assert.equal(payload.install, undefined)
  assert.equal(payload.latest.status, 'latest')

  const odd = createAbout({
    packageInfo: { name: 'dsh-opencode-client', version: '1.0.1', repository: 'https://github.com/yhuan416' },
    releaseSource: function () { return Promise.resolve({ ok: false, error: '网络问题', checkedAt: 3 }) },
    manager: function () { return { listBundles: function () { return Promise.resolve('not an array') } } },
  })
  const second = await odd()
  assert.equal(second.install, undefined)
  assert.equal(second.latest.status, 'unavailable')
})
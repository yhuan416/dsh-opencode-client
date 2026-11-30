/**
 * Web-UI deep links. OpenCode v2's router accepts exactly
 * `/server/<base64url(base)>/session/<id>`; the v1 `/session/<id>` shape throws
 * "Unrecognised route!", so these helpers are the single source for both the
 * tool result and the subagent completion-notice provenance line.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { serverKey, webSessionUrl, sessionLinkLine } from '../lib/links.js'

const BASE = 'http://192.168.4.50:4096'
const KEY = 'aHR0cDovLzE5Mi4xNjguNC41MDo0MDk2'

test('serverKey base64urls the base url without trailing slashes', function () {
  assert.equal(serverKey(BASE), KEY)
  assert.equal(serverKey(BASE + '/'), KEY)
  assert.equal(serverKey(BASE + '///'), KEY)
  assert.equal(serverKey(''), '')
  assert.equal(serverKey(undefined), '')
})

test('webSessionUrl builds the v2 /server/<key>/session/<id> shape', function () {
  assert.equal(
    webSessionUrl({ id: 'n100', url: BASE + '/' }, 'ses_dd56abc'),
    BASE + '/server/' + KEY + '/session/ses_dd56abc',
  )
  // Session ids are encoded rather than trusted.
  assert.equal(
    webSessionUrl({ id: 'x', url: 'http://host:4096' }, 'ses_a b'),
    'http://host:4096/server/aHR0cDovL2hvc3Q6NDA5Ng/session/ses_a%20b',
  )
  assert.equal(webSessionUrl({ id: 'x' }, 'ses_1'), null, 'no url means no link')
  assert.equal(webSessionUrl({ url: BASE }, ''), null)
  assert.equal(webSessionUrl(null, 'ses_1'), null)
  assert.equal(webSessionUrl({ url: '   ' }, 'ses_1'), null)
})

test('sessionLinkLine carries server, session id and a markdown link', function () {
  const line = sessionLinkLine({ id: 'n100', url: BASE }, 'ses_abc')
  assert.match(line, /^\[opencode\] n100 · session ses_abc — \[Open in OpenCode\]\(</)
  assert.ok(line.indexOf(BASE + '/server/' + KEY + '/session/ses_abc') > 0)
  assert.equal(sessionLinkLine({ id: 'x' }, 'ses_abc'), '', 'no url means no provenance line')
})

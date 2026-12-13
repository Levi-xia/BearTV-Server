import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import api from '../src/api.js'
import { database, addUser } from './helpers.mjs'
import { createSession, SESSION_TTL_SECONDS } from '../src/lib/auth.js'
import { applyPlaybackChanges, loadPlaybackState, recordLoginFailure, checkLoginAllowed, pruneBatch } from '../src/lib/db.js'
import { configuration, validateConfiguration } from '../scripts/config.mjs'
import { readJsonBody } from '../src/lib/http.js'

function call(env, path, { method = 'GET', token, body, origin = 'http://nas.local' } = {}) {
  env = { ORIGIN_MODE: 'any', ...env }
  return api.fetch(new Request(`https://api.example/api/v1${path}`, {
    method,
    headers: { origin, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }), env)
}
async function fixture() {
  const DB = database()
  const user = await addUser(DB, 'user1')
  const session = await createSession({ DB }, user.id, new Request('https://api.example'), user.hash)
  return { DB, session }
}

test('any mode supports local cross-origin development without cookies or database on preflight', async () => {
  const response = await call({}, '/auth/login', { method: 'OPTIONS', origin: 'https://demo.vercel.app' })
  assert.equal(response.status, 204)
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  assert.match(response.headers.get('access-control-allow-headers'), /Authorization/)
  assert.equal(response.headers.has('access-control-allow-credentials'), false)
  const denied = await call({ ORIGIN_MODE: 'allowlist', ALLOWED_ORIGINS: 'http://nas.local' }, '/health', { origin: 'https://untrusted.example' })
  assert.equal(denied.status, 403)
  const allowed = await call({ ORIGIN_MODE: 'allowlist', ALLOWED_ORIGINS: 'http://nas.local' }, '/health')
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://nas.local')
  assert.match(allowed.headers.get('vary'), /Origin/)
})

test('subdomain mode allows only exact HTTPS origins below the configured suffix', async () => {
  const env = { ORIGIN_MODE: 'subdomain', ORIGIN_SUFFIX: 'example.com' }
  for (const origin of ['https://app.example.com', 'https://new-platform.example.com']) {
    const response = await call(env, '/health', { origin })
    assert.equal(response.status, 200, origin)
    assert.equal(response.headers.get('access-control-allow-origin'), origin)
    assert.match(response.headers.get('vary'), /Origin/)
  }
  for (const origin of [
    'https://example.com',
    'http://app.example.com',
    'https://evilexample.com',
    'https://example.com.evil.example',
    'https://app.example.com:8443',
    'https://app.example.com.evil.example',
    'null',
  ]) {
    const response = await call(env, '/health', { origin })
    assert.equal(response.status, 403, origin)
  }
  const fallback = await call(env, '/health', { method: 'OPTIONS', origin: 'https://app.example.com' })
  assert.equal(fallback.status, 204)
  assert.equal(fallback.headers.get('access-control-allow-origin'), 'https://app.example.com')
})

test('subdomain mode fails closed on invalid config and permits native clients without an Origin', async () => {
  const invalid = await call({ ORIGIN_MODE: 'subdomain', ORIGIN_SUFFIX: '*.example.com' }, '/health', { origin: 'https://app.example.com' })
  assert.equal(invalid.status, 503)
  const native = await api.fetch(new Request('https://api.example/api/v1/health'), {
    ORIGIN_MODE: 'subdomain', ORIGIN_SUFFIX: 'example.com',
  })
  assert.equal(native.status, 200)
  assert.equal(native.headers.has('access-control-allow-origin'), false)
})

test('login returns fifteen-day fixed session; cookie alone cannot authenticate', async () => {
  const { DB } = await fixture()
  const response = await call({ DB }, '/auth/login', { method: 'POST', body: { username: 'user1', password: 'test-password' } })
  assert.equal(response.status, 200)
  assert.equal(response.headers.has('set-cookie'), false)
  const { data } = await response.json()
  const saved = await DB.prepare('SELECT * FROM api_sessions WHERE session_id=?').bind(data.sessionId).first()
  assert.equal(saved.expires_at - saved.created_at, 15 * 86400000)
  assert.equal(SESSION_TTL_SECONDS, 1296000)
  assert.notEqual(saved.token_hash, data.token)
  assert.equal(data.user.password_hash, undefined)
  const me = await (await call({ DB }, '/auth/me', { token: data.token })).json()
  assert.equal(me.data.user.id, 'user1')
  assert.equal((await DB.prepare('SELECT expires_at FROM api_sessions WHERE session_id=?').bind(data.sessionId).first()).expires_at, saved.expires_at)
  const cookie = await api.fetch(new Request('https://api.example/api/v1/playback', { headers: { cookie: `beartv_session=${data.token}` } }), { DB, ORIGIN_MODE: 'any' })
  assert.equal(cookie.status, 401)
  assert.equal(cookie.headers.get('access-control-allow-origin'), '*')
})

test('expired and revoked sessions cannot read or write playback', async () => {
  const { DB, session } = await fixture()
  await DB.prepare('UPDATE api_sessions SET expires_at=? WHERE session_id=?').bind(Date.now() - 1, session.sessionId).run()
  assert.equal((await call({ DB }, '/playback', { token: session.token })).status, 401)
  const user = await DB.prepare('SELECT password_hash FROM users WHERE id=?').bind('user1').first()
  const fresh = await createSession({ DB }, 'user1', new Request('https://api.example'), user.password_hash)
  await call({ DB }, '/auth/logout', { method: 'POST', token: fresh.token, body: {} })
  assert.equal((await call({ DB }, '/playback', { token: fresh.token })).status, 401)
})

test('password changes revoke every old session and return a new session', async () => {
  const { DB, session } = await fixture()
  const response = await call({ DB }, '/auth/password', {
    method: 'POST', token: session.token, body: { currentPassword: 'test-password', newPassword: 'another-password' },
  })
  assert.equal(response.status, 200)
  const fresh = (await response.json()).data
  assert.equal((await call({ DB }, '/playback', { token: session.token })).status, 401)
  assert.equal((await call({ DB }, '/playback', { token: fresh.token })).status, 200)
  assert.equal((await DB.prepare('SELECT count(*) AS n FROM api_sessions').first()).n, 1)
})

test('playback is isolated per account and idempotent mutations return the same confirmation', async () => {
  const { DB, session } = await fixture()
  const body = { mutationId: crypto.randomUUID(), history: [{ sourceId: 'example', id: '42', title: '剧集', updatedAt: Date.now() }] }
  const first = await call({ DB }, '/playback/sync', { method: 'POST', token: session.token, body })
  assert.equal(first.status, 200)
  const result = await first.json()
  assert.deepEqual(result.data.acceptedHistory, ['example::42'])
  const retry = await (await call({ DB }, '/playback/sync', { method: 'POST', token: session.token, body })).json()
  assert.deepEqual(retry.data, result.data)
  const different = await call({ DB }, '/playback/sync', { method: 'POST', token: session.token, body: { ...body, history: [] } })
  assert.equal(different.status, 409)
  const other = await addUser(DB, 'user2')
  const otherSession = await createSession({ DB }, other.id, new Request('https://api.example'), other.hash)
  const state = (await (await call({ DB }, '/playback', { token: otherSession.token })).json()).data
  assert.deepEqual(state.history, [])
})

test('real SQL deletes resource 42 without deleting 420 or another account', async () => {
  const DB = database(), now = Date.now()
  for (const user of ['user1', 'user2']) {
    await applyPlaybackChanges(DB, user, {
      history: ['42', '420'].map(id => ({ sourceId: 'example', id, updatedAt: now })),
      progress: Object.fromEntries(['42', '420'].map(id => [`example_${id}_0_1`, { currentTime: 20, duration: 100, updatedAt: now }])),
    }, now)
  }
  await applyPlaybackChanges(DB, 'user1', { deletedHistory: ['example::42'] }, now)
  const one = await loadPlaybackState(DB, 'user1', now)
  assert.deepEqual(one.history.map(row => row.id), ['420'])
  assert.deepEqual(Object.keys(one.progress), ['example_420_0_1'])
  assert.equal((await loadPlaybackState(DB, 'user2', now)).history.length, 2)
})

test('clear watermark rejects delayed old history and progress; normalized times agree', async () => {
  const DB = database(), now = Date.now()
  await applyPlaybackChanges(DB, 'user1', { historyClearedAt: now }, now)
  await applyPlaybackChanges(DB, 'user1', {
    history: [{ sourceId: 'example', id: '42', updatedAt: now - 1 }],
    progress: { example_42_0_1: { currentTime: 20, duration: 100, updatedAt: now - 1 } },
  }, now)
  assert.deepEqual((await loadPlaybackState(DB, 'user1', now)).history, [])
  await applyPlaybackChanges(DB, 'user1', { history: [{ sourceId: 'example', id: '42', updatedAt: now + 9999999 }] }, now)
  const row = await DB.prepare('SELECT data,updated_at FROM user_history').first()
  assert.equal(row.updated_at, now + 300000)
  assert.equal(JSON.parse(row.data).updatedAt, row.updated_at)
})

test('invalid progress receives explicit rejection, not a false success', async () => {
  const DB = database()
  const result = await applyPlaybackChanges(DB, 'user1', { progress: { example_42_0_1: { currentTime: -5, duration: 100, updatedAt: Date.now() } } })
  assert.deepEqual(result.acceptedProgress, [])
  assert.equal(result.rejected.length, 1)
})

test('login failure counter updates atomically and blocks eight failures', async () => {
  const DB = database(), now = Date.now()
  await Promise.all(Array.from({ length: 8 }, () => recordLoginFailure(DB, 'rate', now)))
  assert.equal((await DB.prepare('SELECT count FROM login_attempts').first()).count, 8)
  assert.equal(await checkLoginAllowed(DB, 'rate', now), false)
  assert.equal(await checkLoginAllowed(DB, 'rate', now + 900001), true)
})

test('ordinary accounts cannot create users; admins cannot create additional admins', async () => {
  const { DB, session } = await fixture()
  assert.equal((await call({ DB }, '/admin/users', { token: session.token })).status, 403)
  const admin = await addUser(DB, 'admin1', 'admin')
  const adminSession = await createSession({ DB }, admin.id, new Request('https://api.example'), admin.hash)
  const response = await call({ DB }, '/admin/users', { method: 'POST', token: adminSession.token, body: { username: 'newadmin', password: 'test-password', role: 'admin' } })
  assert.equal(response.status, 400)
  const created = await call({ DB }, '/admin/users', { method: 'POST', token: adminSession.token, body: { username: 'normaluser', password: 'test-password' } })
  assert.equal(created.status, 200)
})

test('production commands refuse unconfigured database; local scripts use new resources only', async () => {
  const local = await configuration('local')
  assert.ok(local.database.startsWith('beartv-server-'))
  const values = ['api', 'rooms'].map(name => `name = "beartv-server-${name}"\nservice = "beartv-server-rooms"\ndatabase_name = "beartv-server-db"\ndatabase_id = "00000000-0000-0000-0000-000000000000"`)
  assert.throws(() => validateConfiguration(values, 'production'), /新建 D1/)
  assert.throws(() => validateConfiguration(
    values.map((value, index) => index === 0 ? value.replace('beartv-server-db', 'other-database') : value),
    'local',
  ), /不一致/)
})

test('example API config contains no production domain or database ID', async () => {
  const config = await readFile(new URL('../wrangler.api.example.toml', import.meta.url), 'utf8')
  assert.match(config, /ORIGIN_MODE = "any"/)
  assert.match(config, /ORIGIN_SUFFIX = "example\.com"/)
  assert.match(config, /00000000-0000-0000-0000-000000000000/)
  assert.doesNotMatch(config, /levicy\.com/i)
})

test('request body budget uses UTF-8 bytes, not character count', async () => {
  const text = JSON.stringify({ value: '熊'.repeat(500) })
  assert.ok(text.length < 1000)
  await assert.rejects(readJsonBody(new Request('https://api.example', { method: 'POST', body: text }), 1000), error => error.status === 413)
})

test('admin disable and reset revoke target sessions without affecting another user', async () => {
  const { DB, session } = await fixture()
  const admin = await addUser(DB, 'admin1', 'admin')
  const adminSession = await createSession({ DB }, admin.id, new Request('https://api.example'), admin.hash)
  const disable = await call({ DB }, '/admin/users/user1', { method: 'PATCH', token: adminSession.token, body: { disabled: true } })
  assert.equal(disable.status, 200)
  assert.equal((await call({ DB }, '/playback', { token: session.token })).status, 401)
  assert.equal((await call({ DB }, '/admin/users', { token: adminSession.token })).status, 200)
  const enable = await call({ DB }, '/admin/users/user1', { method: 'PATCH', token: adminSession.token, body: { disabled: false } })
  assert.equal(enable.status, 200)
  const login = (await (await call({ DB }, '/auth/login', { method: 'POST', body: { username: 'user1', password: 'test-password' } })).json()).data
  const reset = await call({ DB }, '/admin/users/user1/reset-password', { method: 'POST', token: adminSession.token, body: { password: 'changed-password' } })
  assert.equal(reset.status, 200)
  assert.equal((await call({ DB }, '/playback', { token: login.token })).status, 401)
})

test('username failure limit also applies across different IP addresses', async () => {
  const { DB } = await fixture()
  for (let n = 0; n < 20; n++) {
    const response = await api.fetch(new Request('https://api.example/api/v1/auth/login', {
      method: 'POST', headers: { 'cf-connecting-ip': `192.0.2.${n}`, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'USER1', password: 'wrong-password' }),
    }), { DB })
    assert.equal(response.status, 401)
  }
  const response = await api.fetch(new Request('https://api.example/api/v1/auth/login', {
    method: 'POST', headers: { 'cf-connecting-ip': '192.0.2.99', 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'user1', password: 'test-password' }),
  }), { DB })
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('retry-after'), '900')
})

test('scheduled cleanup removes at most the configured batch and leaves live rows', async () => {
  const DB = database(), now = Date.now()
  for (let n = 0; n < 3; n++) {
    await DB.prepare('INSERT INTO api_sessions(session_id,token_hash,user_id,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?,?)')
      .bind(`expired${n}`, `hash${n}`, 'user1', now, now, now - 1).run()
  }
  await DB.prepare('INSERT INTO api_sessions(session_id,token_hash,user_id,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?,?)')
    .bind('live', 'livehash', 'user1', now, now, now + 1000).run()
  await pruneBatch(DB, now, 2)
  assert.equal((await DB.prepare('SELECT count(*) AS n FROM api_sessions').first()).n, 2)
  await pruneBatch(DB, now, 2)
  assert.deepEqual((await DB.prepare('SELECT session_id FROM api_sessions').all()).results.map(row => row.session_id), ['live'])
})

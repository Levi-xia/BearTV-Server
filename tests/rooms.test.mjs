import test from 'node:test'
import assert from 'node:assert/strict'
import { WatchRoom } from '../src/rooms-worker.js'
import { createSession } from '../src/lib/auth.js'
import { database, addUser, context } from './helpers.mjs'

// Only the platform's upgrade response/socket transport are emulated.
// Real SQLite, session checks, storage serialization and room logic execute.
const NativeResponse = globalThis.Response
globalThis.Response = class extends NativeResponse {
  constructor(body, init = {}) {
    if (init.status === 101) return { status: 101, webSocket: init.webSocket }
    super(body, init)
  }
}
function socket() {
  let attachment
  return {
    readyState: 1, sent: [], code: null,
    send(value) { this.sent.push(JSON.parse(value)) },
    close(code, reason) { this.readyState = 3; this.code = code; this.reason = reason },
    serializeAttachment(value) { attachment = structuredClone(value) },
    deserializeAttachment() { return structuredClone(attachment) },
  }
}
globalThis.WebSocketPair = class { constructor() { this[0] = socket(); this[1] = socket() } }

const id = 'a'.repeat(32)
const content = { sourceId: 'example', detailId: '42', lineIndex: 0, episodeIndex: 0, title: '剧集' }
const playback = { state: 'paused', position: 0, playbackRate: 1 }
async function fixture() {
  const DB = database(), ctx = context()
  const room = new WatchRoom(ctx, { DB })
  const user = await addUser(DB, 'user1')
  const session = await createSession({ DB }, user.id, new Request('https://api.example'), user.hash)
  function request(action, member = 'user1', body = {}, current = session) {
    return room.fetch(new Request(`https://internal/${id}/${action}`, {
      method: action.startsWith('socket') || action === 'info' ? 'GET' : 'POST',
      headers: { 'x-member': member, 'x-user-name': member, 'x-owner-user': member, 'x-session': current.sessionId, 'x-origin': 'http://nas.local' },
      body: action.startsWith('socket') || action === 'info' ? undefined : JSON.stringify(body),
    }))
  }
  const created = await request('create', 'user1', { content, playback })
  assert.equal(created.status, 200)
  const payload = await created.json()
  assert.equal(payload.success, true)
  const data = payload.data
  return { DB, ctx, room, request, data, session }
}

test('room content uses the client source ID directly without a server whitelist', async () => {
  const DB = database(), room = new WatchRoom(context(), { DB })
  const create = contentValue => room.fetch(new Request(`https://internal/${id}/create`, {
    method: 'POST',
    headers: { 'x-member': 'user1', 'x-user-name': 'user1', 'x-owner-user': 'user1', 'x-session': 'session1' },
    body: JSON.stringify({ content: contentValue, playback }),
  }))
  assert.equal((await create({ ...content, sourceId: 'bad source' })).status, 400)
  assert.equal((await create({ ...content, sourceId: 'custom_source-2', sourceName: '自定义资源' })).status, 200)
})

test('creation returns invitation and first ticket; ticket is single-use and origin-bound', async () => {
  const { ctx, room, request, data } = await fixture()
  assert.equal(data.ticket.length, 43)
  const wrongOrigin = await room.fetch(new Request(`https://internal/${id}/socket?ticket=${data.ticket}`, { headers: { 'x-origin': 'https://different.example' } }))
  assert.equal(wrongOrigin.status, 403)
  const first = await request(`socket?ticket=${data.ticket}`)
  assert.equal(first.status, 101)
  assert.equal(ctx.sockets.length, 1)
  const replay = await request(`socket?ticket=${data.ticket}`)
  assert.equal(replay.status, 403)
  assert.equal(ctx.sockets[0].sent[0].type, 'room_state')
  assert.equal(ctx.sockets[0].sent[0].inviteHash, undefined)
})

test('join is idempotent and a reconnect uses fresh ticket without duplicate membership', async () => {
  const { DB, ctx, request, data } = await fixture()
  const viewer = await addUser(DB, 'user2')
  const session = await createSession({ DB }, viewer.id, new Request('https://api.example'), viewer.hash)
  const joined = (await (await request('join', viewer.id, { invite: data.inviteToken }, session)).json()).data
  assert.equal((await request(`socket?ticket=${joined.ticket}`, viewer.id, {}, session)).status, 101)
  const again = await request('join', viewer.id, {}, session)
  assert.equal(again.status, 200)
  assert.equal((await ctx.storage.get('room')).members.length, 2)
  const reconnect = (await (await request('connection-ticket', viewer.id, {}, session)).json()).data
  assert.equal((await request(`socket?ticket=${reconnect.ticket}`, viewer.id, {}, session)).status, 101)
  assert.equal(ctx.sockets[0].code, 4001)
  assert.equal(ctx.getWebSockets(viewer.id).length, 1)
})

test('revocation blocks new upgrades and closes existing sockets within the cache interval', async t => {
  const { DB, ctx, room, request, data, session } = await fixture()
  await request(`socket?ticket=${data.ticket}`)
  const fresh = (await (await request('connection-ticket')).json()).data
  await DB.prepare('DELETE FROM api_sessions WHERE session_id=?').bind(session.sessionId).run()
  assert.equal((await request(`socket?ticket=${fresh.ticket}`)).status, 401)
  const now = Date.now()
  const original = Date.now
  Date.now = () => now + 31000
  t.after(() => { Date.now = original })
  await room.alarm()
  assert.equal(ctx.sockets[0].code, 4003)
})

test('members can chat, only host controls; stale versions do not change playback', async () => {
  const { DB, ctx, room, request, data } = await fixture()
  await request(`socket?ticket=${data.ticket}`)
  const viewer = await addUser(DB, 'user2')
  const session = await createSession({ DB }, viewer.id, new Request('https://api.example'), viewer.hash)
  const joined = (await (await request('join', viewer.id, { invite: data.inviteToken }, session)).json()).data
  await request(`socket?ticket=${joined.ticket}`, viewer.id, {}, session)
  const [host, guest] = ctx.sockets
  await room.webSocketMessage(guest, JSON.stringify({ type: 'chat', text: '  你好  ' }))
  assert.equal(host.sent.at(-1).message.text, '你好')
  await room.webSocketMessage(guest, JSON.stringify({ type: 'play', playback: { ...playback, state: 'playing' }, stateVersion: 1 }))
  assert.equal(guest.sent.at(-1).type, 'error')
  await room.webSocketMessage(host, JSON.stringify({ type: 'play', playback: { ...playback, state: 'playing' }, stateVersion: 1 }))
  assert.equal((await ctx.storage.get('room')).playback.state, 'playing')
  await room.webSocketMessage(host, JSON.stringify({ type: 'pause', playback, stateVersion: 1 }))
  assert.equal((await ctx.storage.get('room')).playback.state, 'playing')
  await room.webSocketMessage(guest, JSON.stringify({ type: 'chat', text: '   ' }))
  assert.equal(guest.sent.at(-1).type, 'error')
})

test('room expiry closes sockets and clears its storage and D1 rows', async t => {
  const { DB, ctx, room, request, data } = await fixture()
  await request(`socket?ticket=${data.ticket}`)
  const stored = await ctx.storage.get('room')
  const original = Date.now
  Date.now = () => stored.expiresAt + 1
  t.after(() => { Date.now = original })
  await room.alarm()
  assert.equal(ctx.sockets[0].code, 4004)
  assert.equal(await ctx.storage.get('room'), undefined)
  assert.equal((await DB.prepare('SELECT count(*) AS n FROM watch_rooms').first()).n, 0)
  assert.equal(await ctx.storage.getAlarm(), null)
})

test('invalid invitation is denied and a ninth member cannot join', async () => {
  const { DB, request, data } = await fixture()
  for (let n = 2; n <= 9; n++) {
    const user = await addUser(DB, `user${n}`)
    const session = await createSession({ DB }, user.id, new Request('https://api.example'), user.hash)
    if (n === 2) assert.equal((await request('join', user.id, { invite: 'wrong' }, session)).status, 403)
    const response = await request('join', user.id, { invite: data.inviteToken }, session)
    assert.equal(response.status, n === 9 ? 409 : 200)
  }
})

test('concurrent upgrades cannot consume the same ticket twice', async () => {
  const { ctx, request, data } = await fixture()
  const results = await Promise.all([request(`socket?ticket=${data.ticket}`), request(`socket?ticket=${data.ticket}`)])
  assert.deepEqual(results.map(r => r.status).sort(), [101,403])
  assert.equal(ctx.sockets.length, 1)
})

test('steady-state chat and playback reuse authentication cache rather than query D1 per message', async () => {
  const { DB, ctx, room, request, data } = await fixture()
  await request(`socket?ticket=${data.ticket}`)
  const prepare = DB.prepare
  let queries = 0
  DB.prepare = (...args) => { queries++; return prepare(...args) }
  await room.webSocketMessage(ctx.sockets[0], JSON.stringify({ type: 'chat', text: '你好' }))
  await room.webSocketMessage(ctx.sockets[0], JSON.stringify({ type: 'play', playback: { ...playback, state: 'playing' }, stateVersion: 1 }))
  assert.equal(queries, 0)
})

test('partially failed creation is recoverable by alarm cleanup without D1 orphan rows', async () => {
  const DB = database(), ctx = context()
  const room = new WatchRoom(ctx, { DB })
  const batch = DB.batch
  DB.batch = async () => { throw Error('database temporarily unavailable') }
  await assert.rejects(room.fetch(new Request(`https://internal/${id}/create`, {
    method: 'POST', headers: { 'x-member': 'user1', 'x-owner-user': 'user1', 'x-session': 'session1' },
    body: JSON.stringify({ content, playback }),
  })))
  assert.equal((await ctx.storage.get('room')).status, 'creating')
  assert.ok(await ctx.storage.getAlarm())
  DB.batch = batch
  await room.alarm()
  assert.equal(await ctx.storage.get('room'), undefined)
  assert.equal((await DB.prepare('SELECT count(*) AS n FROM watch_rooms').first()).n, 0)
})

test('failed close keeps closed state, refuses joins and retries cleanup on alarm', async () => {
  const { DB, ctx, room, request, data } = await fixture()
  await request(`socket?ticket=${data.ticket}`)
  const batch = DB.batch
  DB.batch = async () => { throw Error('database temporarily unavailable') }
  await assert.rejects(request('close'))
  assert.equal((await ctx.storage.get('room')).status, 'closed')
  assert.equal((await request('join', 'user1', {})).status, 410)
  DB.batch = batch
  await room.alarm()
  assert.equal(await ctx.storage.get('room'), undefined)
})

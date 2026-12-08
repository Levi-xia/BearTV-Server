import { HttpError, allowedOrigin, withCors, ok, errorResponse, readJsonBody } from './lib/http.js'
import { getSessionUser, requireUser, SESSION_TTL_SECONDS } from './lib/auth.js'
import { getDb, isBootstrapNeeded, loadPlaybackState, applyPlaybackChanges, pruneBatch } from './lib/db.js'
import { sha256Hex } from './lib/crypto.js'
import { authRoute } from './routes/auth.js'
import * as users from './routes/admin-users.js'
import * as user from './routes/admin-user.js'
import * as password from './routes/admin-password.js'

async function playback(request, env) {
  const db = getDb(env)
  const account = requireUser(await getSessionUser(env, request))
  if (request.method === 'GET') return ok(await loadPlaybackState(db, account.id))
  if (request.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '请求方法不支持')
  const body = await readJsonBody(request)
  if (!/^[a-f0-9-]{36}$/.test(body.mutationId || '')) throw new HttpError(400, 'INVALID_MUTATION', '缺少有效 mutationId')
  if ((body.history && !Array.isArray(body.history)) || (body.deletedHistory && !Array.isArray(body.deletedHistory))
    || (body.progress && (typeof body.progress !== 'object' || Array.isArray(body.progress)))) throw new HttpError(400, 'INVALID_PAYLOAD', '播放记录格式错误')
  if (body.historyClearedAt !== undefined && (!Number.isFinite(body.historyClearedAt) || body.historyClearedAt < 0)) throw new HttpError(400, 'INVALID_PAYLOAD', '清空时间格式错误')
  const payloadHash = await sha256Hex(JSON.stringify(body))
  const previous = async () => {
    const row = await db.prepare('SELECT payload_hash,result_json FROM playback_mutations WHERE user_id=? AND mutation_id=?').bind(account.id, body.mutationId).first()
    if (row && row.payload_hash !== payloadHash) throw new HttpError(409, 'MUTATION_CONFLICT', 'mutationId 已被其他请求使用')
    return row ? JSON.parse(row.result_json) : null
  }
  const existing = await previous()
  if (existing) return ok(existing)
  try {
    return ok(await applyPlaybackChanges(db, account.id, { ...body, payloadHash }))
  } catch (error) {
    // Concurrent duplicate inserts roll back the entire batch.
    const result = await previous()
    if (result) return ok(result)
    throw error
  }
}

async function watch(path, request, env) {
  if (!env.ROOM_SERVICE) throw new HttpError(503, 'DISABLED', '未配置房间服务')
  const create = path === '/watch/rooms' && request.method === 'POST'
  const match = /^\/watch\/rooms\/([a-f0-9]{32})(?:\/(join|connection-ticket|socket|leave|close))?$/.exec(path)
  if (!create && !match) throw new HttpError(404, 'NOT_FOUND', '房间接口不存在')
  const action = create ? 'create' : match[2] || 'info'
  const id = create ? crypto.randomUUID().replaceAll('-', '') : match[1]
  const headers = new Headers()
  let body
  if (action === 'socket') {
    if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '需要 WebSocket 连接')
    headers.set('upgrade', 'websocket')
    headers.set('x-origin', request.headers.get('origin') || '')
  } else {
    if (request.method !== (action === 'info' ? 'GET' : 'POST')) throw new HttpError(405, 'METHOD_NOT_ALLOWED', '请求方法不支持')
    const account = requireUser(await getSessionUser(env, request))
    headers.set('x-member', account.id)
    headers.set('x-user-name', account.username)
    headers.set('x-owner-user', account.id)
    headers.set('x-session', account.sessionId)
    headers.set('x-origin', request.headers.get('origin') || '')
    body = action === 'info' ? undefined : JSON.stringify(await readJsonBody(request, 8192))
  }
  const url = new URL(`https://internal/${id}/${action}`)
  if (action === 'socket') url.searchParams.set('ticket', new URL(request.url).searchParams.get('ticket') || '')
  return env.ROOM_SERVICE.fetch(new Request(url, { method: request.method, headers, body }))
}

export default {
  async fetch(request, env) {
    const requestId = crypto.randomUUID()
    let origin
    try {
      origin = allowedOrigin(request, env)
      if (request.method === 'OPTIONS') return withCors(new Response(null, { status: 204 }), origin, requestId)
      const pathname = new URL(request.url).pathname
      if (!pathname.startsWith('/api/v1/')) throw new HttpError(404, 'NOT_FOUND', '接口不存在')
      const path = pathname.slice('/api/v1'.length)
      let response
      if (path === '/health' && request.method === 'GET') response = ok({ service: 'beartv-server' })
      else if (path === '/capabilities' && request.method === 'GET') {
        const initialized = !await isBootstrapNeeded(getDb(env))
        response = ok({ service: 'beartv-server', apiVersion: 1, initialized,
          features: { accounts: true, cloudHistory: true, watchRooms: Boolean(env.ROOM_SERVICE), roomChat: Boolean(env.ROOM_SERVICE) },
          auth: { mode: 'bearer-session', sessionTtlSeconds: SESSION_TTL_SECONDS },
          room: { requiresLogin: true, maxMembers: 8, ttlSeconds: 86400, protocolVersion: 1 }, serverAt: Date.now() })
      } else if (path.startsWith('/auth/')) response = await authRoute(path, request, env)
      else if (path === '/playback' && request.method === 'GET' || path === '/playback/sync' && request.method === 'POST') response = await playback(request, env)
      else if (path.startsWith('/watch/')) response = await watch(path, request, env)
      else {
        let module, params = {}
        if (path === '/admin/users') module = users
        else if (/^\/admin\/users\/[^/]+\/reset-password$/.test(path)) { module = password; params.id = path.split('/')[3] }
        else if (/^\/admin\/users\/[^/]+$/.test(path)) { module = user; params.id = path.split('/')[3] }
        const handler = module?.[`onRequest${request.method[0]}${request.method.slice(1).toLowerCase()}`]
        if (!handler) throw new HttpError(404, 'NOT_FOUND', '接口不存在')
        response = await handler({ request, env, params })
      }
      return withCors(response, origin, requestId)
    } catch (error) {
      const response = errorResponse(error)
      if (error.status === 429) response.headers.set('retry-after', '900')
      return withCors(response, origin, requestId)
    }
  },
  async scheduled(controller, env) {
    await pruneBatch(getDb(env), Date.now(), 100)
  },
}

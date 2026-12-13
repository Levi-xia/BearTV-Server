import { HttpError } from './http.js'
import { randomBase64Url, sha256Hex } from './crypto.js'

export const SESSION_TTL_SECONDS = 15 * 24 * 60 * 60
export function publicUser(row) {
  return { id: String(row.id), username: String(row.username), role: row.role === 'admin' ? 'admin' : 'user', createdAt: Number(row.created_at) || 0 }
}
export const adminUserView = row => ({ ...publicUser(row), disabled: Boolean(row.disabled), lastLoginAt: Number(row.last_login_at) || 0 })
export const normalizeUsername = v => String(v || '').trim()
export function validateUsername(v) {
  if (!/^[a-zA-Z0-9_-]{3,32}$/.test(v)) throw new HttpError(400, 'INVALID_USERNAME', '用户名需为 3-32 位字母、数字、下划线或短横线')
}
export function validatePassword(v) {
  if (typeof v !== 'string' || v.length < 6 || v.length > 128) throw new HttpError(400, 'INVALID_PASSWORD', '密码需为 6-128 位')
  return v
}
export function requireUser(user) {
  if (!user) throw new HttpError(401, 'UNAUTHORIZED', '登录已失效，请重新登录')
  return user
}
export function requireAdmin(user) {
  requireUser(user)
  if (user.role !== 'admin') throw new HttpError(403, 'FORBIDDEN', '需要管理员权限')
  return user
}
export async function createSession(env, userId, request, expectedPasswordHash) {
  const token = randomBase64Url(32)
  const sessionId = crypto.randomUUID()
  const now = Date.now()
  const expiresAt = now + SESSION_TTL_SECONDS * 1000
  const result = await env.DB.prepare(
    `INSERT INTO api_sessions(session_id,token_hash,user_id,created_at,last_seen_at,expires_at,device_label)
     SELECT ?,?,?,?, ?,?,? FROM users WHERE id=? AND disabled=0 AND password_hash=?`,
  ).bind(sessionId, await sha256Hex(token), userId, now, now, expiresAt,
    (request.headers.get('user-agent') || '').slice(0, 120), userId, expectedPasswordHash).run()
  if (!result.meta?.changes) throw new HttpError(401, 'UNAUTHORIZED', '账号已变更，请重新登录')
  return { token, sessionId, expiresAt }
}
export async function getSessionById(env, sessionId) {
  const row = await env.DB.prepare(
    `SELECT s.session_id,s.expires_at,s.last_seen_at,u.id,u.username,u.role,u.created_at
     FROM api_sessions s JOIN users u ON u.id=s.user_id
     WHERE s.session_id=? AND s.expires_at>? AND u.disabled=0`,
  ).bind(sessionId, Date.now()).first()
  return row ? { ...publicUser(row), sessionId: row.session_id, expiresAt: row.expires_at } : null
}
export async function getSessionUser(env, request) {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('authorization') || '')
  if (!match) return null
  const row = await env.DB.prepare('SELECT session_id FROM api_sessions WHERE token_hash=?').bind(await sha256Hex(match[1])).first()
  return row ? getSessionById(env, row.session_id) : null
}
export async function revokeUserSessions(env, userId) {
  await env.DB.prepare('DELETE FROM api_sessions WHERE user_id=?').bind(userId).run()
}
export async function loginRateKey(request) {
  return `login:${await sha256Hex(request.headers.get('cf-connecting-ip') || 'local')}`
}

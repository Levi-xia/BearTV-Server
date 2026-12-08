import { HttpError, ok, readJsonBody } from '../lib/http.js'
import { createSession, getSessionUser, requireUser, publicUser, validatePassword, validateUsername, normalizeUsername, loginRateKey } from '../lib/auth.js'
import { getDb, isBootstrapNeeded, findUserByUsername, findUserById, loadPlaybackState, checkLoginAllowed, recordLoginFailure, clearLoginFailures } from '../lib/db.js'
import { PASSWORD_ITERATIONS, hashPassword, timingSafeEqual, randomSalt, sha256Hex } from '../lib/crypto.js'

export async function authRoute(path, request, env) {
  const db = getDb(env)
  if (path === '/auth/login' && request.method === 'POST') {
    if (await isBootstrapNeeded(db)) throw new HttpError(503, 'SERVER_UNINITIALIZED', '请管理员先在服务端初始化账号')
    const body = await readJsonBody(request, 8192)
    const username = normalizeUsername(body.username)
    validateUsername(username)
    const password = validatePassword(body.password)
    const rateKey = await loginRateKey(request)
    const userRateKey = `user:${await sha256Hex(username.toLowerCase())}`
    const allowed = await Promise.all([checkLoginAllowed(db, rateKey), checkLoginAllowed(db, userRateKey)])
    if (allowed.some(value => !value)) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', '尝试次数过多，请 15 分钟后重试')
    const row = await findUserByUsername(db, username)
    const hash = await hashPassword(password, row?.password_salt || 'AAAAAAAAAAAAAAAAAAAAAA==', row?.password_iterations || PASSWORD_ITERATIONS)
    if (!row || !timingSafeEqual(hash, row.password_hash)) {
      await Promise.all([recordLoginFailure(db, rateKey), recordLoginFailure(db, userRateKey, Date.now(), 20)])
      throw new HttpError(401, 'INVALID_CREDENTIALS', '用户名或密码不正确')
    }
    if (row.disabled) throw new HttpError(403, 'ACCOUNT_DISABLED', '账号已停用')
    await Promise.all([clearLoginFailures(db, rateKey), clearLoginFailures(db, userRateKey)])
    const session = await createSession(env, row.id, request, row.password_hash)
    await db.prepare('UPDATE users SET last_login_at=? WHERE id=?').bind(Date.now(), row.id).run()
    return ok({ ...session, user: publicUser(row), state: await loadPlaybackState(db, row.id) })
  }
  const user = await getSessionUser(env, request)
  if (path === '/auth/me' && request.method === 'GET') {
    return ok({ user: user ? publicUser({ ...user, created_at: user.createdAt }) : null, expiresAt: user?.expiresAt, sessionId: user?.sessionId,
      needBootstrap: false, state: user ? await loadPlaybackState(db, user.id) : null })
  }
  requireUser(user)
  if (path === '/auth/logout' && request.method === 'POST') {
    await db.prepare('DELETE FROM api_sessions WHERE session_id=?').bind(user.sessionId).run()
    return ok()
  }
  if (path === '/auth/password' && request.method === 'POST') {
    const body = await readJsonBody(request, 8192)
    const password = validatePassword(body.newPassword)
    const row = await findUserById(db, user.id)
    const currentHash = await hashPassword(String(body.currentPassword || ''), row.password_salt, row.password_iterations)
    if (!timingSafeEqual(currentHash, row.password_hash)) throw new HttpError(400, 'INVALID_PASSWORD', '当前密码不正确')
    const salt = randomSalt()
    const passwordHash = await hashPassword(password, salt)
    // Compare-and-swap protects concurrent password changes.
    const results = await db.batch([
      db.prepare('UPDATE users SET password_hash=?,password_salt=?,password_iterations=?,updated_at=? WHERE id=? AND password_hash=?')
        .bind(passwordHash, salt, PASSWORD_ITERATIONS, Date.now(), user.id, row.password_hash),
      db.prepare('DELETE FROM api_sessions WHERE user_id=? AND EXISTS(SELECT 1 FROM users WHERE id=? AND password_hash=?)').bind(user.id, user.id, passwordHash),
    ])
    if (!results[0].meta?.changes) throw new HttpError(409, 'PASSWORD_CHANGED', '密码已在其他设备修改，请重新登录')
    return ok(await createSession(env, user.id, request, passwordHash))
  }
  if (path === '/auth/sessions' && request.method === 'GET') {
    const result = await db.prepare('SELECT session_id AS id,created_at AS createdAt,expires_at AS expiresAt,device_label AS deviceLabel FROM api_sessions WHERE user_id=? AND expires_at>?').bind(user.id, Date.now()).all()
    return ok({ sessions: result.results, currentSessionId: user.sessionId })
  }
  if (/^\/auth\/sessions\/[^/]+$/.test(path) && request.method === 'DELETE') {
    await db.prepare('DELETE FROM api_sessions WHERE user_id=? AND session_id=?').bind(user.id, path.split('/').at(-1)).run()
    return ok()
  }
  throw new HttpError(404, 'NOT_FOUND', '账号接口不存在')
}

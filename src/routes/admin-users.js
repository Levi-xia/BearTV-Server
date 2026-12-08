import { HttpError, errorResponse, ok, readJsonBody } from '../lib/http.js'
import {
  adminUserView,
  getSessionUser,
  normalizeUsername,
  requireAdmin,
  validatePassword,
  validateUsername,
} from '../lib/auth.js'
import { findUserByUsername, getDb, insertUser } from '../lib/db.js'
import { PASSWORD_ITERATIONS, hashPassword, randomSalt } from '../lib/crypto.js'

export async function onRequestGet({ request, env }) {
  try {
    const db = getDb(env)
    const admin = requireAdmin(await getSessionUser(env, request))
    const result = await db.prepare(
      'SELECT id, username, role, disabled, created_at, last_login_at FROM users ORDER BY created_at ASC',
    ).all()
    return ok({
      users: (result?.results || []).map(adminUserView),
      currentUserId: admin.id,
    })
  } catch (error) {
    return errorResponse(error)
  }
}

export async function onRequestPost({ request, env }) {
  try {
    const db = getDb(env)
    await requireAdmin(await getSessionUser(env, request))

    const body = await readJsonBody(request, 8 * 1024)
    const username = normalizeUsername(body.username)
    validateUsername(username)
    const password = validatePassword(body.password)
    if (body.role && body.role !== 'user') throw new HttpError(400, 'INVALID_ROLE', '这里只能创建普通账号')
    const role = 'user'

    if (await findUserByUsername(db, username)) {
      throw new HttpError(409, 'USERNAME_TAKEN', '该用户名已存在')
    }

    const salt = randomSalt()
    const passwordHash = await hashPassword(password, salt, PASSWORD_ITERATIONS)
    const now = Date.now()
    const id = crypto.randomUUID()

    try {
      await insertUser(db, { id, username, passwordHash, salt, iterations: PASSWORD_ITERATIONS, role, now })
    } catch (error) {
      if (/UNIQUE/i.test(String(error?.message || ''))) {
        throw new HttpError(409, 'USERNAME_TAKEN', '该用户名已存在')
      }
      throw error
    }

    return ok({
      user: adminUserView({ id, username, role, disabled: 0, created_at: now, last_login_at: 0 }),
    })
  } catch (error) {
    return errorResponse(error)
  }
}

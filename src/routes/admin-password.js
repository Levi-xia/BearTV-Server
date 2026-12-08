import { HttpError, errorResponse, ok, readJsonBody } from '../lib/http.js'
import {
  getSessionUser,
  requireAdmin,
  revokeUserSessions,
  validatePassword,
} from '../lib/auth.js'
import { findUserById, getDb } from '../lib/db.js'
import { PASSWORD_ITERATIONS, hashPassword, randomSalt } from '../lib/crypto.js'

/** 管理员重置普通账号密码，并让该账号所有设备下线 */
export async function onRequestPost({ request, env, params }) {
  try {
    const db = getDb(env)
    await requireAdmin(await getSessionUser(env, request))

    const id = String(params?.id || '')
    if (!id) throw new HttpError(400, 'INVALID_INPUT', '缺少账号 ID')
    const target = await findUserById(db, id)
    if (!target) throw new HttpError(404, 'NOT_FOUND', '账号不存在')
    if (target.role === 'admin') {
      throw new HttpError(403, 'FORBIDDEN', '管理员账号的密码请在账号面板中自行修改')
    }

    const body = await readJsonBody(request, 8 * 1024)
    const password = validatePassword(body.password)

    const salt = randomSalt()
    const passwordHash = await hashPassword(password, salt, PASSWORD_ITERATIONS)
    await db.batch([
      db.prepare('UPDATE users SET password_hash=?,password_salt=?,password_iterations=?,updated_at=? WHERE id=?')
        .bind(passwordHash, salt, PASSWORD_ITERATIONS, Date.now(), target.id),
      db.prepare('DELETE FROM api_sessions WHERE user_id=?').bind(target.id),
    ])

    return ok({ id: String(target.id) })
  } catch (error) {
    return errorResponse(error)
  }
}

import { HttpError, errorResponse, ok, readJsonBody } from '../lib/http.js'
import {
  adminUserView,
  getSessionUser,
  requireAdmin,
  revokeUserSessions,
} from '../lib/auth.js'
import { deleteUserCompletely, findUserById, getDb } from '../lib/db.js'

async function loadTarget(db, params, admin) {
  const id = String(params?.id || '')
  if (!id) throw new HttpError(400, 'INVALID_INPUT', '缺少账号 ID')
  const target = await findUserById(db, id)
  if (!target) throw new HttpError(404, 'NOT_FOUND', '账号不存在')
  if (target.role === 'admin') {
    throw new HttpError(403, 'FORBIDDEN', '管理员账号不能在此修改')
  }
  if (String(target.id) === String(admin.id)) {
    throw new HttpError(403, 'FORBIDDEN', '不能修改当前登录账号')
  }
  return target
}

/** 停用 / 启用普通账号 */
export async function onRequestPatch({ request, env, params }) {
  try {
    const db = getDb(env)
    const admin = requireAdmin(await getSessionUser(env, request))
    const target = await loadTarget(db, params, admin)

    const body = await readJsonBody(request, 4 * 1024)
    if (typeof body.disabled !== 'boolean') {
      throw new HttpError(400, 'INVALID_INPUT', '缺少 disabled 参数')
    }

    const now = Date.now()
    await db.batch([
      db.prepare('UPDATE users SET disabled = ?, updated_at = ? WHERE id = ?')
        .bind(body.disabled ? 1 : 0, now, target.id),
      ...(body.disabled ? [db.prepare('DELETE FROM api_sessions WHERE user_id=?').bind(target.id)] : []),
    ])

    target.disabled = body.disabled ? 1 : 0
    return ok({ user: adminUserView(target) })
  } catch (error) {
    return errorResponse(error)
  }
}

/** 删除普通账号及其全部云端播放数据 */
export async function onRequestDelete({ request, env, params }) {
  try {
    const db = getDb(env)
    const admin = requireAdmin(await getSessionUser(env, request))
    const target = await loadTarget(db, params, admin)
    await deleteUserCompletely(db, target.id)
    return ok({ id: String(target.id) })
  } catch (error) {
    return errorResponse(error)
  }
}

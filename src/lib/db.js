/**
 * D1 数据访问
 *
 * 播放记录/进度表结构与前端本地结构一一对应：
 * - record_key 与前端 key 完全一致（历史 = `${sourceId}::${id}`，进度 = progressKey）
 * - data 存前端原始 JSON，不再派生字段，保证两边读写一致
 * 只额外保存 user_id 与 updated_at 用于隔离和增量查询。
 */
import { HttpError, isMissingTableError } from './http.js'

export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000
export const HISTORY_LIMIT = 50
export const PROGRESS_LIMIT = 500
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000
const MAX_FUTURE_MS = 5 * 60 * 1000
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const LOGIN_MAX_ATTEMPTS = 8

export function getDb(env) {
  if (!env?.DB) throw new HttpError(503, 'DB_UNAVAILABLE', '云端数据库未绑定')
  return env.DB
}

export async function countUsers(db) {
  const row = await db.prepare('SELECT COUNT(*) AS total FROM users').first()
  return Number(row?.total) || 0
}

export async function isBootstrapNeeded(db) {
  try {
    return (await countUsers(db)) === 0
  } catch (error) {
    if (isMissingTableError(error)) throw new HttpError(503, 'DB_UNAVAILABLE', '云端数据库未初始化')
    throw error
  }
}

export function findUserByUsername(db, username) {
  return db.prepare('SELECT * FROM users WHERE username = ?').bind(username).first()
}

export async function findUserById(db, id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first()
}

export async function insertUser(db, user) {
  await db.prepare(
    `INSERT INTO users (id, username, password_hash, password_salt, password_iterations, role, disabled, created_at, updated_at, last_login_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, NULL)`,
  ).bind(
    user.id,
    user.username,
    user.passwordHash,
    user.salt,
    user.iterations,
    user.role,
    user.now,
    user.now,
  ).run()
}

export async function updateUserPassword(db, userId, { passwordHash, salt, iterations }, now) {
  await db.prepare(
    'UPDATE users SET password_hash = ?, password_salt = ?, password_iterations = ?, updated_at = ? WHERE id = ?',
  ).bind(passwordHash, salt, iterations, now, userId).run()
}

export async function deleteUserCompletely(db, userId) {
  await db.batch([
    db.prepare('DELETE FROM api_sessions WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM playback_mutations WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM user_history WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM user_progress WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM user_meta WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM users WHERE id = ?').bind(userId),
  ])
}

export async function ensureMeta(db, userId) {
  await db.prepare(
    'INSERT INTO user_meta (user_id, history_cleared_at, last_prune_at) VALUES (?, 0, 0) ON CONFLICT(user_id) DO NOTHING',
  ).bind(userId).run()
}

export async function loadPlaybackState(db, userId, now = Date.now()) {
  const cutoff = now - RETENTION_MS
  const meta = await db.prepare('SELECT history_cleared_at FROM user_meta WHERE user_id = ?').bind(userId).first()
  // 清空记录时写入过水位线：早于它的历史与进度都视为已删除，不再下发给客户端
  const threshold = Math.max(cutoff, Number(meta?.history_cleared_at) || 0)
  const [historyResult, progressResult] = await Promise.all([
    db.prepare(
      'SELECT data FROM user_history WHERE user_id = ? AND updated_at > ? ORDER BY updated_at DESC LIMIT ?',
    ).bind(userId, threshold, HISTORY_LIMIT).all(),
    db.prepare(
      'SELECT record_key, data FROM user_progress WHERE user_id = ? AND updated_at > ? ORDER BY updated_at DESC LIMIT ?',
    ).bind(userId, threshold, PROGRESS_LIMIT).all(),
  ])

  const history = []
  for (const row of historyResult?.results || []) {
    try {
      history.push(JSON.parse(row.data))
    } catch {
      // 跳过损坏的行
    }
  }

  const progress = {}
  for (const row of progressResult?.results || []) {
    try {
      progress[row.record_key] = JSON.parse(row.data)
    } catch {
      // 跳过损坏的行
    }
  }

  return {
    history,
    progress,
    historyClearedAt: Number(meta?.history_cleared_at) || 0,
  }
}

function normalizeUpdatedAt(value, now) {
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) return now
  const max = now + MAX_FUTURE_MS
  if (num > max) return max
  if (num < now - RETENTION_MS) return null
  return Math.floor(num)
}

function serializeItem(item, maxBytes) {
  try {
    const data = JSON.stringify(item)
    if (!data || new TextEncoder().encode(data).length > maxBytes) return null
    return data
  } catch {
    return null
  }
}

/**
 * 写入客户端上报的变化。同一 key 只有 updatedAt 不早于云端时才覆盖，
 * 因此多设备乱序到达也不会把新进度写回旧值。
 */
export async function applyPlaybackChanges(db, userId, payload, now = Date.now()) {
  const statements = [
    db.prepare(
      'INSERT INTO user_meta (user_id, history_cleared_at, last_prune_at) VALUES (?, 0, 0) ON CONFLICT(user_id) DO NOTHING',
    ).bind(userId),
  ]

  let savedHistory = 0
  let savedProgress = 0
  let savedDeletes = 0
  let acceptedClearAt = 0
  const acceptedHistory = [], acceptedProgress = [], acceptedDeletes = [], rejected = []
  let cost = 0

  // 免费版 D1 每次调用可执行的查询数有限，单次最多处理 15+15 条
  const history = Array.isArray(payload?.history) ? payload.history : []
  for (const item of history) {
    const key = `${item?.sourceId || ''}::${item?.id || ''}`
    if (savedHistory >= 15 || cost >= 30) { rejected.push({ type: 'history', key, code: 'BATCH_LIMIT' }); continue }
    if (!item || typeof item.sourceId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(item.sourceId)
      || !['string','number'].includes(typeof item.id) || !item.id || key.length > 256) {
      rejected.push({ type: 'history', key, code: 'INVALID_ITEM' }); continue
    }
    const updatedAt = normalizeUpdatedAt(item.updatedAt, now)
    const data = serializeItem({ ...item, updatedAt }, 16 * 1024)
    if (updatedAt === null || !data) { rejected.push({ type: 'history', key, code: 'INVALID_ITEM' }); continue }
    const recordKey = key
    statements.push(
      db.prepare(
        `INSERT INTO user_history (user_id, record_key, data, updated_at)
         SELECT ?, ?, ?, ? WHERE ? > COALESCE((SELECT history_cleared_at FROM user_meta WHERE user_id=?),0)
         ON CONFLICT(user_id, record_key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
         WHERE excluded.updated_at >= user_history.updated_at`,
      ).bind(userId, recordKey, data, updatedAt, updatedAt, userId),
    )
    savedHistory += 1
    acceptedHistory.push(key); cost++
  }

  const progress = payload?.progress && typeof payload.progress === 'object' && !Array.isArray(payload.progress)
    ? payload.progress
    : {}
  for (const [key, item] of Object.entries(progress)) {
    if (savedProgress >= 15 || cost >= 30) { rejected.push({ type: 'progress', key, code: 'BATCH_LIMIT' }); continue }
    if (!/^[a-z0-9][a-z0-9_-]{0,63}_.+_[0-9]+_[0-9]+$/.test(key) || key.length > 256 || !item || typeof item !== 'object' || Array.isArray(item)
      || !Number.isFinite(item.currentTime) || item.currentTime < 0 || !Number.isFinite(item.duration) || item.duration < 0
    ) {
      rejected.push({ type: 'progress', key, code: 'INVALID_ITEM' }); continue
    }
    const updatedAt = normalizeUpdatedAt(item.updatedAt, now)
    const data = serializeItem({ ...item, updatedAt }, 16 * 1024)
    if (updatedAt === null || !data) { rejected.push({ type: 'progress', key, code: 'INVALID_ITEM' }); continue }
    statements.push(
      db.prepare(
        `INSERT INTO user_progress (user_id, record_key, data, updated_at)
         SELECT ?, ?, ?, ? WHERE ? > COALESCE((SELECT history_cleared_at FROM user_meta WHERE user_id=?),0)
         ON CONFLICT(user_id, record_key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
         WHERE excluded.updated_at >= user_progress.updated_at`,
      ).bind(userId, key, data, updatedAt, updatedAt, userId),
    )
    savedProgress += 1
    acceptedProgress.push(key); cost++
  }

  // 单条删除：直接删掉这条历史，以及该剧集所有集的进度。
    // 不做墓碑——其它设备若确实又在播放，重新写入记录是预期行为。
  const deletes = Array.isArray(payload?.deletedHistory) ? payload.deletedHistory : []
  for (const key of deletes) {
    if (savedDeletes >= 15 || cost + 2 > 30) { rejected.push({ type: 'delete', key, code: 'BATCH_LIMIT' }); continue }
    if (typeof key !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}::.+$/.test(key) || key.length > 256) {
      rejected.push({ type: 'delete', key, code: 'INVALID_ITEM' }); continue
    }
    const recordKey = key
    statements.push(
      db.prepare('DELETE FROM user_history WHERE user_id = ? AND record_key = ?').bind(userId, recordKey),
    )
    // 进度 key 形如 `${sourceId}_${id}_${line}_${episode}`，用精确前缀一次删掉所有集
    const progressBase = recordKey.replace('::', '_')
    statements.push(
      db.prepare('DELETE FROM user_progress WHERE user_id = ? AND (record_key=? OR substr(record_key, 1, ?) = ?)').bind(userId, progressBase, progressBase.length + 1, `${progressBase}_`),
    )
    savedDeletes += 1
    acceptedDeletes.push(key); cost += 2
  }

  if (payload?.historyClearedAt) {
    const raw = Number(payload.historyClearedAt)
    if (Number.isFinite(raw) && raw > 0) {
      const clearedAt = Math.floor(Math.min(raw, now + MAX_FUTURE_MS))
      acceptedClearAt = clearedAt
      statements.push(
        db.prepare(
          `INSERT INTO user_meta (user_id, history_cleared_at, last_prune_at) VALUES (?, ?, 0)
           ON CONFLICT(user_id) DO UPDATE SET history_cleared_at = MAX(user_meta.history_cleared_at, excluded.history_cleared_at)`,
        ).bind(userId, clearedAt),
      )
      statements.push(
        db.prepare('DELETE FROM user_history WHERE user_id = ? AND updated_at <= ?').bind(userId, clearedAt),
      )
      // 历史与进度是一体的：清空记录时把同一水位线之前的播放进度一并删除，
      // 否则客户端清空后再次进入剧集会从云端把旧进度拉回来续播
      statements.push(
        db.prepare('DELETE FROM user_progress WHERE user_id = ? AND updated_at <= ?').bind(userId, clearedAt),
      )
    }
  }

  const result = { savedHistory, savedProgress, savedDeletes, acceptedHistory, acceptedProgress, acceptedDeletes, acceptedClearAt, rejected, serverAt: now }
  if (payload.mutationId) {
    statements.push(db.prepare('INSERT INTO playback_mutations(user_id,mutation_id,payload_hash,result_json,created_at) VALUES(?,?,?,?,?)')
      .bind(userId, payload.mutationId, payload.payloadHash, JSON.stringify(result), now))
  }
  await db.batch(statements)
  await pruneIfNeeded(db, userId, now)

  return result
}

/** 每天最多执行一次：清掉 30 天前的数据，并限制单账号历史/进度行数 */
async function pruneIfNeeded(db, userId, now) {
  const meta = await db.prepare('SELECT last_prune_at FROM user_meta WHERE user_id = ?').bind(userId).first()
  if (meta && now - (Number(meta.last_prune_at) || 0) < PRUNE_INTERVAL_MS) return

  const cutoff = now - RETENTION_MS
  await db.batch([
    db.prepare('DELETE FROM user_history WHERE user_id = ? AND updated_at < ?').bind(userId, cutoff),
    db.prepare('DELETE FROM user_progress WHERE user_id = ? AND updated_at < ?').bind(userId, cutoff),
    db.prepare(
      'DELETE FROM user_history WHERE user_id = ? AND record_key NOT IN (SELECT record_key FROM user_history WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?)',
    ).bind(userId, userId, HISTORY_LIMIT),
    db.prepare(
      'DELETE FROM user_progress WHERE user_id = ? AND record_key NOT IN (SELECT record_key FROM user_progress WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?)',
    ).bind(userId, userId, PROGRESS_LIMIT),
    db.prepare('UPDATE user_meta SET last_prune_at = ? WHERE user_id = ?').bind(now, userId),
  ])
}

// ---- 登录限流（按 IP 哈希，不保存明文 IP） ----

export async function checkLoginAllowed(db, rateKey, now = Date.now()) {
  const row = await db.prepare('SELECT blocked_until FROM login_attempts WHERE rate_key = ?').bind(rateKey).first()
  return !row || Number(row.blocked_until) <= now
}

export async function recordLoginFailure(db, rateKey, now = Date.now(), threshold = 8) {
  await db.prepare(
    `INSERT INTO login_attempts(rate_key,count,window_start,blocked_until) VALUES(?,1,?,0)
     ON CONFLICT(rate_key) DO UPDATE SET
       count=CASE WHEN excluded.window_start-login_attempts.window_start>=900000 THEN 1 ELSE login_attempts.count+1 END,
       blocked_until=CASE WHEN excluded.window_start-login_attempts.window_start<900000 AND login_attempts.count+1>=?
         THEN excluded.window_start+900000 ELSE login_attempts.blocked_until END,
       window_start=CASE WHEN excluded.window_start-login_attempts.window_start>=900000 THEN excluded.window_start ELSE login_attempts.window_start END`,
  ).bind(rateKey, now, threshold).run()
}

export async function clearLoginFailures(db, rateKey) {
  await db.prepare('DELETE FROM login_attempts WHERE rate_key = ?').bind(rateKey).run()
}

export async function pruneBatch(db, now = Date.now(), limit = 100) {
  const cutoff = now - RETENTION_MS
  await db.batch([
    db.prepare('DELETE FROM api_sessions WHERE session_id IN (SELECT session_id FROM api_sessions WHERE expires_at<=? LIMIT ?)').bind(now, limit),
    db.prepare('DELETE FROM playback_mutations WHERE rowid IN (SELECT rowid FROM playback_mutations WHERE created_at<? LIMIT ?)').bind(now - 86400000, limit),
    db.prepare('DELETE FROM user_history WHERE rowid IN (SELECT rowid FROM user_history WHERE updated_at<? LIMIT ?)').bind(cutoff, limit),
    db.prepare('DELETE FROM user_progress WHERE rowid IN (SELECT rowid FROM user_progress WHERE updated_at<? LIMIT ?)').bind(cutoff, limit),
    db.prepare('DELETE FROM login_attempts WHERE rate_key IN (SELECT rate_key FROM login_attempts WHERE blocked_until<? AND window_start<? LIMIT ?)').bind(now, now - 86400000, limit),
    db.prepare('DELETE FROM watch_rooms WHERE room_id IN (SELECT room_id FROM watch_rooms WHERE expires_at<=? LIMIT ?)').bind(now, limit),
    db.prepare('DELETE FROM watch_room_members WHERE rowid IN (SELECT rowid FROM watch_room_members WHERE room_id NOT IN (SELECT room_id FROM watch_rooms) LIMIT ?)').bind(limit),
    db.prepare('DELETE FROM watch_room_events WHERE id IN (SELECT id FROM watch_room_events WHERE room_id NOT IN (SELECT room_id FROM watch_rooms) OR created_at<? LIMIT ?)').bind(now - 7 * 86400000, limit),
  ])
}

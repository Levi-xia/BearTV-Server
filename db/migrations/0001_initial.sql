-- BearTV 云端账号与播放记录表结构（Cloudflare D1 / SQLite）
-- 仅用于新 D1。通过 npm run db:migrate:local / db:migrate:production 执行。

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_iterations INTEGER NOT NULL DEFAULT 10000,
  role TEXT NOT NULL DEFAULT 'user',
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_login_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users (username COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS api_sessions (
  session_id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE NOT NULL,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  device_label TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_api_sessions_user ON api_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_api_sessions_expires ON api_sessions (expires_at);

CREATE TABLE IF NOT EXISTS playback_mutations (
  user_id TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, mutation_id)
);
CREATE INDEX IF NOT EXISTS idx_mutations_created ON playback_mutations (created_at);

-- 每个账号一行：清空历史水位线 + 上次清理时间
CREATE TABLE IF NOT EXISTS user_meta (
  user_id TEXT PRIMARY KEY,
  history_cleared_at INTEGER NOT NULL DEFAULT 0,
  last_prune_at INTEGER NOT NULL DEFAULT 0
);

-- record_key 与前端一致：`${sourceId}::${id}`；data 是前端观看历史条目的原始 JSON
CREATE TABLE IF NOT EXISTS user_history (
  user_id TEXT NOT NULL,
  record_key TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, record_key)
);

CREATE INDEX IF NOT EXISTS idx_history_updated ON user_history (user_id, updated_at DESC);

-- record_key 与前端一致：progressKey；data 是前端进度对象的原始 JSON
CREATE TABLE IF NOT EXISTS user_progress (
  user_id TEXT NOT NULL,
  record_key TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, record_key)
);

CREATE INDEX IF NOT EXISTS idx_progress_updated ON user_progress (user_id, updated_at DESC);

-- 登录失败限流（rate_key = sha256(IP)）
CREATE TABLE IF NOT EXISTS login_attempts (
  rate_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL DEFAULT 0,
  blocked_until INTEGER NOT NULL DEFAULT 0
);

-- 一起观看房间。实时连接和短期状态由 Durable Object 负责，D1 保存恢复所需的快照。
CREATE TABLE IF NOT EXISTS watch_rooms (
  room_id TEXT PRIMARY KEY,
  owner_user_id TEXT,
  invite_token_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  source_id TEXT NOT NULL,
  source_name TEXT,
  detail_id TEXT NOT NULL,
  line_index INTEGER NOT NULL DEFAULT 0,
  episode_index INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  episode_label TEXT,
  playback_state TEXT NOT NULL DEFAULT 'paused',
  position_seconds REAL NOT NULL DEFAULT 0,
  playback_rate REAL NOT NULL DEFAULT 1,
  state_version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  closed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_watch_rooms_expiry
  ON watch_rooms (expires_at);


CREATE TABLE IF NOT EXISTS watch_room_members (
  room_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  user_id TEXT,
  role TEXT NOT NULL DEFAULT 'viewer',
  joined_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  left_at INTEGER,
  PRIMARY KEY (room_id, member_id)
);

CREATE INDEX IF NOT EXISTS idx_watch_room_members_room
  ON watch_room_members (room_id, last_seen_at);

CREATE TABLE IF NOT EXISTS watch_room_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  member_id TEXT,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_watch_room_events_room
  ON watch_room_events (room_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_watch_room_events_created
  ON watch_room_events (created_at);


CREATE INDEX IF NOT EXISTS idx_login_attempts_cleanup
  ON login_attempts (blocked_until, window_start);

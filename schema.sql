-- Mimir's whole state lives in D1. Run with: npm run db:init

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id    INTEGER NOT NULL,
  role       TEXT    NOT NULL,          -- user | assistant
  content    TEXT    NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, id);

CREATE TABLE IF NOT EXISTS notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id    INTEGER NOT NULL,
  body       TEXT    NOT NULL,
  tags       TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reminders (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id    INTEGER NOT NULL,
  body       TEXT    NOT NULL,
  due_at     INTEGER NOT NULL,
  status     TEXT    NOT NULL DEFAULT 'pending',   -- pending | sent | cancelled
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(status, due_at);

CREATE TABLE IF NOT EXISTS pending_actions (
  id         TEXT    PRIMARY KEY,
  chat_id    INTEGER NOT NULL,
  tool       TEXT    NOT NULL,
  args       TEXT    NOT NULL,
  summary    TEXT    NOT NULL,
  status     TEXT    NOT NULL DEFAULT 'pending',   -- pending | approved | denied | expired | failed
  result     TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  day        TEXT    NOT NULL,          -- YYYY-MM-DD in the user's timezone
  model      TEXT    NOT NULL,
  in_tokens  INTEGER NOT NULL DEFAULT 0,
  out_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

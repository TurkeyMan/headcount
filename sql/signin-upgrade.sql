CREATE TABLE IF NOT EXISTS personal_access_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT, token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id), prefix TEXT NOT NULL, label TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('read','read_write')), company_ids TEXT,
  created_at TEXT NOT NULL, last_used_at TEXT, expires_at TEXT, revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS personal_access_tokens_user ON personal_access_tokens(user_id);
CREATE TABLE IF NOT EXISTS pat_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, pat_id INTEGER NOT NULL REFERENCES personal_access_tokens(id),
  actor_user_id INTEGER NOT NULL REFERENCES users(id), action TEXT NOT NULL, at TEXT NOT NULL, detail TEXT NOT NULL
);

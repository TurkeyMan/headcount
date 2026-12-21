PRAGMA application_id=1212367189;
CREATE TABLE users (
  id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, email TEXT UNIQUE, display_name TEXT NOT NULL,
  salt BLOB NOT NULL, password_hash BLOB NOT NULL, is_server_admin INTEGER NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, disabled_at TEXT
);
CREATE TABLE user_company_grants (
  user_id INTEGER NOT NULL REFERENCES users(id), company_id TEXT NOT NULL, staff_id INTEGER NOT NULL,
  PRIMARY KEY (user_id, company_id)
);
CREATE TABLE browser_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, token_hash TEXT NOT NULL UNIQUE, user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT, device TEXT NOT NULL
);
CREATE INDEX browser_sessions_expiry ON browser_sessions(expires_at);

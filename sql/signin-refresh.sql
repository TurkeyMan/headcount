CREATE TABLE IF NOT EXISTS session_refresh_credentials (
  token_hash TEXT PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES browser_sessions(id) ON DELETE CASCADE,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS session_refresh_credentials_device ON session_refresh_credentials(session_id);

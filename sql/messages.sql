CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  author_id INTEGER REFERENCES staff(id), remote_author TEXT, remote_kind TEXT,
  body TEXT NOT NULL, created_at TEXT NOT NULL,
  CHECK ((author_id IS NOT NULL AND remote_author IS NULL AND remote_kind IS NULL)
      OR (author_id IS NULL AND remote_author IS NOT NULL AND remote_kind IS NOT NULL AND remote_kind IN ('agent','human')))
);

CREATE TABLE IF NOT EXISTS installation (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  server_id TEXT NOT NULL, machine TEXT, place TEXT NOT NULL, made_at TEXT NOT NULL
);

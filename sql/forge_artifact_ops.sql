CREATE TABLE IF NOT EXISTS forge_artifact_ops (
  id INTEGER PRIMARY KEY, op TEXT NOT NULL CHECK (op IN ('runs','artifacts','releases','download','head')),
  staff_id INTEGER NOT NULL REFERENCES staff(id), session_id INTEGER, project_id INTEGER NOT NULL REFERENCES projects(id),
  account_id INTEGER NOT NULL, repo_id TEXT NOT NULL, args TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','failed')),
  result TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS forge_artifact_ops_pending ON forge_artifact_ops(op, id) WHERE state='pending';

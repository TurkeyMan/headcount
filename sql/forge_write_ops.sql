CREATE TABLE IF NOT EXISTS forge_write_ops (
  id INTEGER PRIMARY KEY, op TEXT NOT NULL CHECK (op IN ('push','pr_create','pr_update','pr_close','pr_comment','pr_resolve','pr_merge','issue_comment','issue_close')),
  staff_id INTEGER NOT NULL REFERENCES staff(id), session_id INTEGER, project_id INTEGER NOT NULL REFERENCES projects(id),
  ticket_id INTEGER REFERENCES tickets(id), account_id INTEGER NOT NULL, repo_id TEXT NOT NULL, worktree_id INTEGER,
  pr_number INTEGER, args TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','failed')),
  result TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS forge_write_ops_pending ON forge_write_ops(op, id) WHERE state='pending';

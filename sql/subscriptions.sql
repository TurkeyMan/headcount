CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id),
  target_type TEXT NOT NULL,                   -- ticket | conversation | kb_article | project | tag | event_type | staff | forge_repo
  target TEXT NOT NULL, created_at TEXT NOT NULL,
  project_id INTEGER REFERENCES projects(id) CHECK (project_id IS NULL OR target_type='event_type')
);

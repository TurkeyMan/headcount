-- Empty until explicitly registered after the local owner exists. Not launch configuration or grants.
CREATE TABLE IF NOT EXISTS company (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  id TEXT NOT NULL, name TEXT NOT NULL, home TEXT NOT NULL,
  owner_id INTEGER NOT NULL REFERENCES staff(id)
);
CREATE TABLE IF NOT EXISTS command_results (
  id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL REFERENCES tickets(id), item_id INTEGER REFERENCES items(id),
  command TEXT NOT NULL, cwd TEXT NOT NULL, exit_code INTEGER NOT NULL,
  started_at TEXT NOT NULL, ended_at TEXT NOT NULL, staff_id INTEGER NOT NULL REFERENCES staff(id),
  session_id INTEGER REFERENCES sessions(id), vault_id INTEGER NOT NULL REFERENCES vault(id),
  original_bytes INTEGER NOT NULL, retained_bytes INTEGER NOT NULL, screenshot_mime TEXT,
  note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS command_results_ticket ON command_results(ticket_id,id);

-- ── org ──
CREATE TABLE IF NOT EXISTS startup_guidance (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  company_name TEXT NOT NULL, company_text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS positions (
  id INTEGER PRIMARY KEY, slug TEXT NOT NULL, title TEXT NOT NULL,   -- unique among active roles: positions_active_slug
  description TEXT NOT NULL DEFAULT '', role_prompt TEXT NOT NULL DEFAULT '',
  reports_to INTEGER REFERENCES positions(id),
  kind TEXT NOT NULL DEFAULT 'standing',      -- standing: persistent role | worker: pool for spawned temporary staff
  model TEXT, can_manage INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS position_workdirs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id INTEGER NOT NULL REFERENCES positions(id),
  path TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE (position_id, path)
);
CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  kind TEXT NOT NULL,                          -- agent | human
  manager_id INTEGER REFERENCES staff(id),     -- explicit override (spawned workers report to their spawner)
  status TEXT NOT NULL DEFAULT 'active',       -- active | paused (T-43: frozen, nothing runs) | retired
  persona TEXT, created_at TEXT NOT NULL
);
-- a account is a named reference to credentials an agent session runs under. The secret itself is never stored here:
-- kind 'default' = this machine's own Claude account; 'config_dir' = a separately signed-in profile directory;
-- 'api_key_env' = the NAME of an environment variable (set where the host runs) that holds an API key.
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, provider TEXT NOT NULL DEFAULT 'claude',
  kind TEXT NOT NULL DEFAULT 'default', value TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
);
-- T-59: survives account deletion. Carry this high-water mark when moving accounts to another store.
CREATE TABLE IF NOT EXISTS account_id_sequence (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1), last_id INTEGER NOT NULL CHECK (last_id>=0)
);
-- who occupies which position, and when. Many-to-many; until NULL = open-ended.
CREATE TABLE IF NOT EXISTS seats (
  id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id), position_id INTEGER NOT NULL REFERENCES positions(id),
  since TEXT NOT NULL, until TEXT, note TEXT
);
CREATE INDEX IF NOT EXISTS seats_staff ON seats(staff_id);
CREATE INDEX IF NOT EXISTS seats_position ON seats(position_id);
-- a session is one agent's private working context (inner monologue), acting as a staff member in a seat
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id), position_id INTEGER REFERENCES positions(id),
  sdk_session_id TEXT, status TEXT NOT NULL,   -- queued | running | idle | done | failed
  prompt TEXT,                                 -- pending prompt for the next turn (status=queued)
  home_dir TEXT, ticket_id INTEGER, turns INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
  end_requested INTEGER NOT NULL DEFAULT 0, keep_home INTEGER NOT NULL DEFAULT 0,
  summary TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ended_at TEXT
);
-- side-context memories: Markdown bodies indexed by key and a one-line summary. Owned by a staff member (personal),
-- a position (shared by its occupants) or a project. Sessions see the index; bodies are read on demand.
CREATE TABLE IF NOT EXISTS context (
  owner_type TEXT NOT NULL,                    -- staff | position | project
  owner_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
  updated_by INTEGER NOT NULL REFERENCES staff(id), updated_at TEXT NOT NULL, PRIMARY KEY (owner_type, owner_id, key)
);
-- ── conversations ──
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, agenda TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,                          -- chat | escalation | decision. A chat is whoever was selected: two people or many
  status TEXT NOT NULL DEFAULT 'open',         -- open | concluded (posting again reopens)
  created_by INTEGER NOT NULL REFERENCES staff(id), summary TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id), staff_id INTEGER NOT NULL REFERENCES staff(id),
  joined_at TEXT NOT NULL, last_read_id INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (conversation_id, staff_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  author_id INTEGER REFERENCES staff(id), remote_author TEXT, remote_kind TEXT,
  body TEXT NOT NULL, created_at TEXT NOT NULL,
  CHECK ((author_id IS NOT NULL AND remote_author IS NULL AND remote_kind IS NULL)
      OR (author_id IS NULL AND remote_author IS NOT NULL AND remote_kind IS NOT NULL AND remote_kind IN ('agent','human')))
);
CREATE INDEX IF NOT EXISTS messages_conv ON messages(conversation_id, id);
CREATE INDEX IF NOT EXISTS messages_author ON messages(author_id, id);   -- T-49: each agent's latest message, for the web UI's waiting-on
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(body);
CREATE VIRTUAL TABLE IF NOT EXISTS conv_fts USING fts5(title, agenda, summary, tags);   -- rowid = conversation id
-- images posted with a message (T-22). The message body carries a marker "[image A-<id>: name]"; the file lives at
-- DATA_DIR/<path> (path is relative, e.g. attachments/A-3.png). Only files recorded here are ever served.
CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL REFERENCES messages(id), path TEXT NOT NULL,
  mime TEXT NOT NULL, bytes INTEGER NOT NULL, created_by INTEGER NOT NULL REFERENCES staff(id), created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS attachments_message ON attachments(message_id);
-- One local member per linked transcript. Peer IDs never reference local staff or messages.
CREATE TABLE IF NOT EXISTS peer_chats (
  conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id), link TEXT NOT NULL UNIQUE,
  local_staff INTEGER NOT NULL REFERENCES staff(id),
  peer_company TEXT NOT NULL, peer_staff INTEGER NOT NULL, peer_handle TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS peer_chat_outbox (
  id INTEGER PRIMARY KEY, delivery TEXT NOT NULL UNIQUE,
  conversation_id INTEGER NOT NULL REFERENCES peer_chats(conversation_id),
  message_id INTEGER UNIQUE REFERENCES messages(id), opening INTEGER NOT NULL, urgent INTEGER NOT NULL,
  retry_at TEXT
);
CREATE INDEX IF NOT EXISTS peer_chat_order ON peer_chat_outbox(conversation_id,id);
CREATE TABLE IF NOT EXISTS peer_chat_received (
  delivery TEXT PRIMARY KEY, conversation_id INTEGER NOT NULL REFERENCES peer_chats(conversation_id)
);
-- A hosted stdio tool can ask Serve to resolve an address without opening another company's DB.
CREATE TABLE IF NOT EXISTS peer_chat_requests (
  id TEXT PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  intent TEXT NOT NULL, expires_at TEXT NOT NULL, proof TEXT NOT NULL, result TEXT, error TEXT
);
-- ── knowledge base ──
CREATE TABLE IF NOT EXISTS kb_articles (
  id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  created_by INTEGER NOT NULL, updated_by INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kb_revisions (
  id INTEGER PRIMARY KEY, article_id INTEGER NOT NULL REFERENCES kb_articles(id), version INTEGER NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL, author_id INTEGER NOT NULL, note TEXT, created_at TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(title, body, tags);                 -- rowid = article id
-- ── shared tagging and cross-references ──
CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS taggings (
  tag_id INTEGER NOT NULL REFERENCES tags(id), entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL,
  PRIMARY KEY (tag_id, entity_type, entity_id)
);
CREATE INDEX IF NOT EXISTS taggings_entity ON taggings(entity_type, entity_id);
CREATE TABLE IF NOT EXISTS links (
  id INTEGER PRIMARY KEY, from_type TEXT NOT NULL, from_id INTEGER NOT NULL, to_type TEXT NOT NULL, to_id INTEGER NOT NULL,
  note TEXT, created_by INTEGER, created_at TEXT NOT NULL, UNIQUE (from_type, from_id, to_type, to_id)
);
-- ── projects ──
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  lead_id INTEGER REFERENCES staff(id), status TEXT NOT NULL DEFAULT 'active',
  now TEXT NOT NULL DEFAULT '',                -- one line: where the project is at
  health TEXT NOT NULL DEFAULT 'green',        -- green | amber | red
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS milestones (
  id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id), title TEXT NOT NULL,
  due_at TEXT, status TEXT NOT NULL DEFAULT 'open',   -- open | done | dropped
  created_at TEXT NOT NULL
);
-- ── tickets (tasks, epics, issues) ──
CREATE TABLE IF NOT EXISTS ticket_templates (
  id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'task',
  brief TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]',
  items TEXT NOT NULL DEFAULT '[]',            -- [{kind, text}] copied into items on creation
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'task',   -- task | epic | issue
  project_id INTEGER REFERENCES projects(id), milestone_id INTEGER REFERENCES milestones(id),
  parent_id INTEGER REFERENCES tickets(id), template_id INTEGER REFERENCES ticket_templates(id),
  title TEXT NOT NULL, brief TEXT NOT NULL DEFAULT '',
  now TEXT NOT NULL DEFAULT '',                -- one line: where the work is at right now (overwritten, not appended)
  status TEXT NOT NULL DEFAULT 'open',         -- backlog | open | in_progress | blocked | review | signed_off | done | cancelled
  priority TEXT NOT NULL DEFAULT 'normal',     -- low | normal | high | urgent
  created_by INTEGER NOT NULL REFERENCES staff(id),
  owner_id INTEGER REFERENCES staff(id),       -- the manager responsible for it
  assignee_id INTEGER REFERENCES staff(id),    -- who is working it
  origin_ticket_id INTEGER REFERENCES tickets(id), origin_session_id INTEGER,   -- where an issue was discovered
  due_at TEXT, workdirs TEXT NOT NULL DEFAULT '[]', result TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT
);
-- Declared pointers, separate from verified review/merge evidence.
CREATE TABLE IF NOT EXISTS ticket_code_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER NOT NULL REFERENCES tickets(id),
  version INTEGER NOT NULL DEFAULT 1,
  repo_url TEXT, local_path TEXT, branch TEXT, base_ref TEXT, pr_url TEXT, title TEXT,
  added_by INTEGER NOT NULL REFERENCES staff(id), added_at TEXT NOT NULL,
  updated_by INTEGER NOT NULL REFERENCES staff(id), updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ticket_code_refs_ticket ON ticket_code_refs(ticket_id, id);
CREATE TABLE IF NOT EXISTS worktree_requests (
  id INTEGER PRIMARY KEY, company_id TEXT NOT NULL, ticket_id INTEGER NOT NULL REFERENCES tickets(id),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  staff_id INTEGER NOT NULL REFERENCES staff(id), session_id INTEGER, requested_path TEXT NOT NULL,
  path TEXT, repo TEXT, base_ref TEXT, base TEXT, created_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','ready','failed')),
  reused INTEGER NOT NULL DEFAULT 0, error TEXT
);
CREATE INDEX IF NOT EXISTS worktree_requests_pending ON worktree_requests(company_id, id) WHERE state='pending';
CREATE INDEX IF NOT EXISTS worktree_requests_ticket ON worktree_requests(company_id, ticket_id, id);
-- Worktrees of Serve-managed repository mirrors, placed in a session home. Operations are queued for the Host, which alone
-- holds forge credentials; result is the JSON answer worktree_status returns.
CREATE TABLE IF NOT EXISTS managed_worktree_ops (
  id INTEGER PRIMARY KEY, op TEXT NOT NULL CHECK(op IN ('create','fetch','remove')),
  staff_id INTEGER NOT NULL REFERENCES staff(id), session_id INTEGER NOT NULL, project_id INTEGER NOT NULL REFERENCES projects(id),
  ticket_id INTEGER REFERENCES tickets(id), account_id INTEGER NOT NULL, repo_id TEXT NOT NULL, worktree_id INTEGER,
  name TEXT, branch TEXT, force INTEGER NOT NULL DEFAULT 0, delete_branch INTEGER NOT NULL DEFAULT 0,
  cleanup INTEGER NOT NULL DEFAULT 0,   -- 1: queued by retirement; keeps dirty work and unpublished branches
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','ready','failed')),
  result TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS managed_worktree_ops_pending ON managed_worktree_ops(id) WHERE state='pending';
-- Codex threads and Claude sessions Headcount created (started or forked), with the account and native profile fingerprint
-- they were written to. Only these are archived when their worker retires; imported originals and historical copies are never
-- listed. archive: NULL kept | pending | archived | missing | failed. The Host works pending rows whose next_at has passed.
CREATE TABLE IF NOT EXISTS native_threads (
  id INTEGER PRIMARY KEY, runtime TEXT NOT NULL DEFAULT 'codex' CHECK(runtime IN ('codex','claude')),
  thread_id TEXT NOT NULL, session_id INTEGER NOT NULL, staff_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL, profile TEXT NOT NULL, created_at TEXT NOT NULL,
  archive TEXT CHECK(archive IN ('pending','archived','missing','failed')),
  generation INTEGER NOT NULL DEFAULT 0,   -- bumped by each queuing or cancellation; a job writes only its own generation
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT, error TEXT, archived_at TEXT,
  UNIQUE(profile, thread_id)
);
CREATE INDEX IF NOT EXISTS native_threads_staff ON native_threads(staff_id);
CREATE INDEX IF NOT EXISTS native_threads_pending ON native_threads(next_at) WHERE archive='pending';
CREATE TABLE IF NOT EXISTS managed_worktrees (
  id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id), session_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL REFERENCES projects(id), ticket_id INTEGER REFERENCES tickets(id),
  account_id INTEGER NOT NULL, repo_id TEXT NOT NULL, home TEXT NOT NULL, path TEXT NOT NULL, branch TEXT NOT NULL,
  base_ref TEXT NOT NULL, base TEXT NOT NULL, created_at TEXT NOT NULL, removed_at TEXT,
  pushed_branch TEXT, pushed_head TEXT   -- the branch and commit the last worktree_push published
);
CREATE UNIQUE INDEX IF NOT EXISTS managed_worktrees_live ON managed_worktrees(path) WHERE removed_at IS NULL;
-- Agents' writes through a write-enabled forge account: pushes of their managed worktrees and PR changes. Tools queue them;
-- the Host, which alone holds credentials, runs them. args is the validated request; result is what forge_op_status returns.

CREATE TABLE IF NOT EXISTS forge_write_ops (
  id INTEGER PRIMARY KEY, op TEXT NOT NULL CHECK (op IN ('push','pr_create','pr_update','pr_close','pr_comment','pr_resolve','pr_merge','issue_comment','issue_close')),
  staff_id INTEGER NOT NULL REFERENCES staff(id), session_id INTEGER, project_id INTEGER NOT NULL REFERENCES projects(id),
  ticket_id INTEGER REFERENCES tickets(id), account_id INTEGER NOT NULL, repo_id TEXT NOT NULL, worktree_id INTEGER,
  pr_number INTEGER, args TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','failed')),
  result TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS forge_write_ops_pending ON forge_write_ops(op, id) WHERE state='pending';

-- Agents' reads of CI runs, artifacts, releases and review PR heads, and their downloads, through a linked repository's forge
-- account. Tools queue them for the Host, which alone holds credentials; result is what forge_artifact_status returns.

CREATE TABLE IF NOT EXISTS forge_artifact_ops (
  id INTEGER PRIMARY KEY, op TEXT NOT NULL CHECK (op IN ('runs','artifacts','releases','download','head')),
  staff_id INTEGER NOT NULL REFERENCES staff(id), session_id INTEGER, project_id INTEGER NOT NULL REFERENCES projects(id),
  account_id INTEGER NOT NULL, repo_id TEXT NOT NULL, args TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','failed')),
  result TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS forge_artifact_ops_pending ON forge_artifact_ops(op, id) WHERE state='pending';

-- Signed-off PR heads Serve has made ready (or decided not to) through a write-enabled forge account.
CREATE TABLE IF NOT EXISTS forge_pr_ready (
  ticket_id INTEGER NOT NULL REFERENCES tickets(id), pr TEXT NOT NULL, head TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('done','held','skipped','failed')), detail TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (ticket_id, pr, head)
);
-- structured state of a ticket or project: what is in scope, the risks and considerations, checklist entries.
-- open -> done when addressed; struck when the assessment turned out wrong (kept, crossed out, with the reason).
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY, owner_type TEXT NOT NULL,   -- ticket | project
  owner_id INTEGER NOT NULL,
  kind TEXT NOT NULL,                          -- scope | risk | consideration | check
  text TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open',   -- open | done | struck
  outcome TEXT,                                -- one line: how it was addressed / why it was struck
  sub_ticket_id INTEGER REFERENCES tickets(id),   -- farmed out: state follows that ticket
  created_by INTEGER NOT NULL, updated_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS items_owner ON items(owner_type, owner_id);
CREATE TABLE IF NOT EXISTS ticket_deps (
  ticket_id INTEGER NOT NULL REFERENCES tickets(id), depends_on INTEGER NOT NULL REFERENCES tickets(id),
  PRIMARY KEY (ticket_id, depends_on)
);
CREATE INDEX IF NOT EXISTS ticket_deps_prerequisite ON ticket_deps(depends_on, ticket_id);
CREATE TABLE IF NOT EXISTS ticket_log (                -- terse: one short line per entry
  id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL REFERENCES tickets(id), author_id INTEGER NOT NULL,
  kind TEXT NOT NULL,                          -- note | change
  body TEXT NOT NULL, created_at TEXT NOT NULL
);
-- ── signalling ──
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, type TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL,
  actor_id INTEGER, summary TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_progress_actor ON events(actor_id, id)
  WHERE type='worker.progress' OR type='ticket.progress' OR type='ticket.status';
CREATE INDEX IF NOT EXISTS events_collaboration_actor ON events(actor_id, id)
  WHERE type='collaboration.requested';
CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id),
  target_type TEXT NOT NULL,                   -- ticket | conversation | kb_article | project | tag | event_type | staff | forge_repo
  target TEXT NOT NULL, created_at TEXT NOT NULL,
  project_id INTEGER REFERENCES projects(id) CHECK (project_id IS NULL OR target_type='event_type')
);
CREATE TABLE IF NOT EXISTS notices (
  id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id), event_id INTEGER NOT NULL REFERENCES events(id),
  urgent INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL, created_at TEXT NOT NULL, delivered_at TEXT, read_at TEXT
);
CREATE INDEX IF NOT EXISTS notices_pending ON notices(staff_id, delivered_at);
CREATE TABLE IF NOT EXISTS landings (
  id INTEGER PRIMARY KEY, requester_id INTEGER NOT NULL REFERENCES staff(id),
  review_item_id INTEGER NOT NULL REFERENCES items(id), review_event_id INTEGER NOT NULL REFERENCES events(id),
  review_stamp TEXT NOT NULL, reviewer_id INTEGER NOT NULL REFERENCES staff(id), verdict TEXT NOT NULL,
  approval_event_id INTEGER REFERENCES events(id),
  rebase_assertion_id INTEGER REFERENCES events(id),
  commit_id TEXT NOT NULL, base_id TEXT NOT NULL, tree_id TEXT NOT NULL,
  review_base_id TEXT,
  sync_destination TEXT, sync_state TEXT, sync_detail TEXT,
  state TEXT NOT NULL, candidate_id TEXT, detail TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS landings_state ON landings(state, id);
-- a decision someone needs from someone else before they can go on: situation, one question, a few options
-- T-266 global pause: a row means the host is held. Running turns finish; nothing new is delivered, started or routed until it is deleted.
-- confirmed_at: set by the host once no message is mid-handoff to a runtime; until then the pause is shown as "pausing", not in effect.
CREATE TABLE IF NOT EXISTS host_hold (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  paused_at TEXT NOT NULL, paused_by INTEGER NOT NULL REFERENCES staff(id), confirmed_at TEXT
);
-- T-247: GitHub PR state changes a review causes (ready on PASS, back to draft on a new round). The host drains these with
-- its own gh identity; the actor is whose review action caused it. A newer action on the same PR skips older pending ones.
CREATE TABLE IF NOT EXISTS pr_actions (
  id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL REFERENCES tickets(id), pr TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('ready','draft')), request_event_id INTEGER NOT NULL REFERENCES events(id),
  actor_id INTEGER NOT NULL REFERENCES staff(id),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','skipped','failed')),
  attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL, finished_at TEXT,
  mutating_at TEXT   -- set before gh pr ready: the PR may be ready even if what followed failed; reconciled, never dropped
);
CREATE INDEX IF NOT EXISTS pr_actions_pending ON pr_actions(state, next_at, id);
-- T-247: the last behind-master reading per open ticket PR; nudged=1 once the author was told for this threshold crossing.
CREATE TABLE IF NOT EXISTS pr_behind (
  pr TEXT PRIMARY KEY, ticket_id INTEGER NOT NULL REFERENCES tickets(id), behind_by INTEGER NOT NULL,
  limit_n INTEGER NOT NULL, nudged INTEGER NOT NULL DEFAULT 0, checked_at TEXT NOT NULL
);
-- Company-wide policy values by key (T-247: pr.rebase_behind_limit). Projects may override with their own column.
CREATE TABLE IF NOT EXISTS company_settings (
  key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_by INTEGER REFERENCES staff(id), updated_at TEXT NOT NULL
);
-- Read accounts own their repository inventories and CI check policy.
CREATE TABLE IF NOT EXISTS forge_accounts (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL, authority TEXT NOT NULL, installation_id TEXT NOT NULL, owner_id TEXT, credential_ref TEXT,
  github_login TEXT, label TEXT,
  access TEXT NOT NULL DEFAULT 'read_only' CHECK (access IN ('read_only','read_write')),   -- read_write: pushes and PR changes
  generation INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('staged','ok','denied','rate_limited','disconnected')),
  detail TEXT, paused_until INTEGER,
  updated_by INTEGER REFERENCES staff(id), updated_at TEXT NOT NULL,
  UNIQUE (provider, authority, installation_id)
);
CREATE TABLE IF NOT EXISTS forge_account_repositories (
  account_id INTEGER NOT NULL REFERENCES forge_accounts(id),
  repo_id TEXT NOT NULL, name TEXT NOT NULL, base TEXT NOT NULL,
  PRIMARY KEY (account_id, repo_id), UNIQUE (account_id, name)
);
CREATE TABLE IF NOT EXISTS forge_account_ci_requirements (
  account_id INTEGER NOT NULL, repo_id TEXT NOT NULL, name TEXT NOT NULL, publisher TEXT NOT NULL,
  PRIMARY KEY (account_id, repo_id, name, publisher),
  FOREIGN KEY (account_id, repo_id) REFERENCES forge_account_repositories(account_id, repo_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS forge_project_revisions (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS forge_project_repositories (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL, repo_id TEXT NOT NULL, base TEXT NOT NULL,
  access TEXT NOT NULL DEFAULT 'read_write' CHECK (access IN ('read_write','read_only')),
  PRIMARY KEY (project_id, repo_id),
  FOREIGN KEY (account_id, repo_id) REFERENCES forge_account_repositories(account_id, repo_id) ON DELETE CASCADE
);
-- The folder of each repository's mirror, fixed when it is made because worktrees point into it. No row: named by repository id.
CREATE TABLE IF NOT EXISTS forge_repository_folders (
  repo_id TEXT PRIMARY KEY, folder TEXT NOT NULL UNIQUE COLLATE NOCASE
);
-- Serve's clone of each linked repository. No row: not started. error holds the last failure until a clone succeeds.
CREATE TABLE IF NOT EXISTS forge_repository_clones (
  repo_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('cloning','ready','failed')),
  error TEXT, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS forge_ci_projects (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  enforced INTEGER NOT NULL DEFAULT 0 CHECK (enforced IN (0,1))
);
-- Linked PRs the feedback observer reads. Cursors hold conditional-read validators for the account, generation and
-- binding revision that made them; a change of any of those discards them. baselined_at: existing items recorded silently.
CREATE TABLE IF NOT EXISTS forge_pr_feedback_prs (
  repo_id TEXT NOT NULL, pr_number INTEGER NOT NULL, url TEXT NOT NULL,
  account_id INTEGER NOT NULL, generation INTEGER NOT NULL, binding_revision INTEGER,
  state TEXT CHECK (state IN ('open','closed')), cursors TEXT NOT NULL DEFAULT '{}', tickets TEXT NOT NULL DEFAULT '[]',
  threads TEXT, threads_at INTEGER, threads_complete INTEGER, baselined_at TEXT, observed_at TEXT, due_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repo_id, pr_number)
);
-- Each merged PR, recorded once whether Serve merged it or an observer saw it merged, so the merge makes one pr.merged
-- event. event_id is null for a merge recorded quietly because it happened before the PR was linked.
CREATE TABLE IF NOT EXISTS forge_pr_merges (
  repo_id TEXT NOT NULL, pr_number INTEGER NOT NULL, url TEXT NOT NULL, head TEXT NOT NULL, merge_commit TEXT NOT NULL,
  event_id INTEGER, recorded_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, pr_number)
);
-- When each PR URL entered a ticket's result text; removing it from the result forgets it.
CREATE TABLE IF NOT EXISTS ticket_result_prs (
  ticket_id INTEGER NOT NULL REFERENCES tickets(id), pr_url TEXT NOT NULL, linked_at TEXT NOT NULL,
  PRIMARY KEY (ticket_id, pr_url)
);
-- When Serve began watching each linked PR, in its observer's clock (ms). An observed merge before it is historical.
CREATE TABLE IF NOT EXISTS forge_pr_watched (
  repo_id TEXT NOT NULL, pr_number INTEGER NOT NULL, since INTEGER NOT NULL,
  PRIMARY KEY (repo_id, pr_number)
);
-- Every PR conversation comment, review and inline review comment seen, by its immutable GitHub ID. Text is external and untrusted.
CREATE TABLE IF NOT EXISTS forge_pr_feedback (
  repo_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('issue_comment','review','review_comment')), item_id TEXT NOT NULL,
  pr_number INTEGER NOT NULL, node_id TEXT, author TEXT NOT NULL, association TEXT NOT NULL, state TEXT,
  path TEXT, line INTEGER, in_reply_to TEXT, review_id TEXT, commit_id TEXT, url TEXT NOT NULL,
  body TEXT NOT NULL, truncated INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT,
  observed_at TEXT NOT NULL, notified_event INTEGER, self_authored INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repo_id, kind, item_id)
);
CREATE INDEX IF NOT EXISTS forge_pr_feedback_pr ON forge_pr_feedback (repo_id, pr_number, kind, created_at);
-- Watched repositories the issue observer reads. Cursors hold update-time watermarks and the validators made for the
-- account, generation, project and binding revision recorded here; a change of any of those discards the validators.
-- baselined_at is null while nobody watches, so watching again starts from a silent baseline.
CREATE TABLE IF NOT EXISTS forge_issue_repos (
  repo_id TEXT PRIMARY KEY, name TEXT NOT NULL, account_id INTEGER NOT NULL, generation INTEGER NOT NULL,
  project_id INTEGER NOT NULL, binding_revision INTEGER, cursors TEXT NOT NULL DEFAULT '{}',
  baselined_at TEXT, observed_at TEXT, due_at INTEGER NOT NULL DEFAULT 0
);
-- Ticket observations have their own project/repository cursor even when a repository subscription reads the same issue.
CREATE TABLE IF NOT EXISTS forge_ticket_issue_repos (
  repo_id TEXT NOT NULL, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL, account_id INTEGER NOT NULL, generation INTEGER NOT NULL, binding_revision INTEGER,
  cursors TEXT NOT NULL DEFAULT '{}', baselined_at TEXT, observed_at TEXT, due_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repo_id, project_id)
);
-- Every observed issue and issue comment, by number or immutable GitHub ID. Text is external and untrusted.
CREATE TABLE IF NOT EXISTS forge_issues (
  repo_id TEXT NOT NULL, number INTEGER NOT NULL, issue_id TEXT NOT NULL, author TEXT NOT NULL, association TEXT NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL, truncated INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('open','closed')), state_reason TEXT, labels TEXT NOT NULL DEFAULT '[]',
  comments INTEGER NOT NULL DEFAULT 0, url TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  observed_at TEXT NOT NULL, notified_event INTEGER,
  PRIMARY KEY (repo_id, number)
);
CREATE TABLE IF NOT EXISTS forge_issue_comments (
  repo_id TEXT NOT NULL, comment_id TEXT NOT NULL, issue_number INTEGER NOT NULL, author TEXT NOT NULL, association TEXT NOT NULL,
  body TEXT NOT NULL, truncated INTEGER NOT NULL DEFAULT 0, url TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT,
  observed_at TEXT NOT NULL, notified_event INTEGER,
  PRIMARY KEY (repo_id, comment_id)
);
CREATE INDEX IF NOT EXISTS forge_issue_comments_issue ON forge_issue_comments (repo_id, issue_number, created_at);
-- One ticket controls the managed state of a GitHub issue within this company.
CREATE TABLE IF NOT EXISTS ticket_forge_issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER NOT NULL UNIQUE REFERENCES tickets(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL, issue_number INTEGER NOT NULL, issue_url TEXT NOT NULL, linked_at TEXT NOT NULL,
  synced_status TEXT, due_at INTEGER NOT NULL DEFAULT 0, failure_key TEXT,
  UNIQUE (repo_id, issue_number)
);
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY, asker_id INTEGER NOT NULL REFERENCES staff(id), to_id INTEGER NOT NULL REFERENCES staff(id),
  session_id INTEGER REFERENCES sessions(id), ticket_id INTEGER REFERENCES tickets(id),
  situation TEXT NOT NULL, question TEXT NOT NULL, options TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open', answer TEXT, answered_by INTEGER REFERENCES staff(id), created_at TEXT NOT NULL, answered_at TEXT
);
CREATE INDEX IF NOT EXISTS requests_open ON requests(status, to_id);
-- T-56: why an agent stopped, recorded as it ends a turn idle (rest_note). Kept for stoppage counts over time.
-- turns = the session's finished-turn count when written: the note is fresh while the session has finished no turn after the one it was written in.
CREATE TABLE IF NOT EXISTS rest_notes (
  id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id), session_id INTEGER REFERENCES sessions(id), ticket_id INTEGER REFERENCES tickets(id),
  category TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', on_ref TEXT, turns INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rest_notes_staff ON rest_notes(staff_id, id);
-- ── spend (T-41): one row per finished turn, metadata only. NULL = the runtime did not report it (Codex reports no cost). ──
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sessions(id), staff_id INTEGER NOT NULL REFERENCES staff(id),
  ticket_id INTEGER,                           -- the session's ticket when the turn ended
  conversation_ids TEXT NOT NULL DEFAULT '[]', -- conversations whose notices this turn handled; each gets an even share
  runtime TEXT, model TEXT, account_id INTEGER,
  cost_usd REAL, tokens_in INTEGER, tokens_out INTEGER,   -- tokens_in excludes cache reads and writes
  cache_read INTEGER, cache_write INTEGER, at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ledger_session ON ledger(session_id);
CREATE INDEX IF NOT EXISTS ledger_ticket ON ledger(ticket_id);
-- T-57: bounded poll history; reset records survive sample pruning.
CREATE TABLE IF NOT EXISTS usage_samples (
  id INTEGER PRIMARY KEY, account_id INTEGER, account_name TEXT NOT NULL, provider TEXT NOT NULL, window_key TEXT NOT NULL, label TEXT NOT NULL,
  used_pct REAL NOT NULL, resets_at TEXT, sampled_at TEXT NOT NULL, duration_ms INTEGER,
  source TEXT NOT NULL, period_started_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_samples_window ON usage_samples(account_id,window_key,id);
CREATE INDEX IF NOT EXISTS usage_samples_time ON usage_samples(sampled_at);
CREATE TABLE IF NOT EXISTS usage_resets (
  id INTEGER PRIMARY KEY, account_id INTEGER, account_name TEXT NOT NULL, provider TEXT NOT NULL, window_key TEXT NOT NULL, label TEXT NOT NULL,
  previous_used_pct REAL NOT NULL, unused_pct REAL NOT NULL, previous_resets_at TEXT, resets_at TEXT,
  previous_sampled_at TEXT NOT NULL, detected_at TEXT NOT NULL, period_started_at TEXT NOT NULL,
  timing TEXT NOT NULL, reason TEXT NOT NULL, awaiting_drop INTEGER NOT NULL DEFAULT 0, awaiting_schedule INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS usage_resets_window ON usage_resets(account_id,window_key,id);
CREATE INDEX IF NOT EXISTS ledger_account_time ON ledger(account_id,at);
-- T-304: burn views filter company and worker windows on raw at (C-875).
CREATE INDEX IF NOT EXISTS ledger_at ON ledger(at);
CREATE INDEX IF NOT EXISTS ledger_staff_time ON ledger(staff_id,at);
-- Antigravity plan allocation (agy-quota.ts): overlapping turns on one sign-in form a cluster; its probe evidence, the price
-- in force when it started and each turn's estimate are kept for audit. Reported cost stays in ledger.cost_usd.
CREATE TABLE IF NOT EXISTS quota_clusters (
  id INTEGER PRIMARY KEY, account_id INTEGER, account_name TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
  status TEXT NOT NULL DEFAULT 'open', plan TEXT, usd_week REAL, allocation_version TEXT NOT NULL,
  before_json TEXT, after_json TEXT, deltas_json TEXT,
  -- Turns in the cluster that left no estimate row (their ledger row or estimate could not be written): no turn is allocated.
  unrecorded_turns INTEGER NOT NULL DEFAULT 0,
  -- The agy sign-in the cluster measured (machine, or a profile directory); account records of one sign-in share it.
  signin TEXT,
  -- Account records of this sign-in that joined the cluster named different plans: its price is unknown.
  plans_differ INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS quota_clusters_signin ON quota_clusters(signin,id);
CREATE TABLE IF NOT EXISTS quota_estimates (
  ledger_id INTEGER PRIMARY KEY, cluster_id INTEGER NOT NULL, usd REAL, status TEXT NOT NULL, reason TEXT
);
CREATE INDEX IF NOT EXISTS quota_estimates_cluster ON quota_estimates(cluster_id);
-- ── retained session output ──
-- Repositories that still need git worktree prune because a removed session home held worktrees of theirs. Written before the
-- home is removed and deleted once the prune succeeds, so an error or an exit in between is retried after a restart.
CREATE TABLE IF NOT EXISTS worktree_prunes (
  repo TEXT PRIMARY KEY, home TEXT NOT NULL, created_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT
);
CREATE TABLE IF NOT EXISTS vault (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', rel_path TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0, staff_id INTEGER NOT NULL, session_id INTEGER, ticket_id INTEGER, created_at TEXT NOT NULL
);
-- T-141 / D-66: optional structured rounds. Legacy events/chats remain untouched.
-- T-237 / D-118: handles of deleted workers. Never reissued, so old "@handle" text never points at someone new.
CREATE TABLE IF NOT EXISTS reserved_handles (
  handle TEXT PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id), reserved_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS review_rounds (
  request_event_id INTEGER PRIMARY KEY REFERENCES events(id),
  ticket_id INTEGER NOT NULL REFERENCES tickets(id), round INTEGER NOT NULL,
  requester_id INTEGER NOT NULL REFERENCES staff(id), reviewer_id INTEGER NOT NULL REFERENCES staff(id),
  item_id INTEGER NOT NULL REFERENCES items(id), source_id TEXT NOT NULL, packet_json TEXT NOT NULL,
  result_json TEXT, result_event_id INTEGER REFERENCES events(id),
  created_at TEXT NOT NULL, submitted_at TEXT, superseded_at TEXT, UNIQUE(ticket_id, round)
);

CREATE TABLE IF NOT EXISTS finalisation_artifacts (
 id INTEGER PRIMARY KEY AUTOINCREMENT, company_id TEXT NOT NULL, ticket_id INTEGER NOT NULL REFERENCES tickets(id),
 mode TEXT NOT NULL DEFAULT 'metadata' CHECK(mode='metadata'),
 execution_authority TEXT NOT NULL DEFAULT 'none' CHECK(execution_authority='none'),
 canonical_json TEXT NOT NULL, hash TEXT NOT NULL, request_key TEXT NOT NULL,
 request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^a-f0-9]*'),
 recorded_by INTEGER NOT NULL REFERENCES staff(id), recorded_at TEXT NOT NULL,
 metadata_event_id INTEGER NOT NULL UNIQUE REFERENCES events(id),
 series_root_id INTEGER, predecessor_id INTEGER UNIQUE, version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(state IN ('declared','operator_attested_metadata','withdrawn')),
 kind TEXT NOT NULL CHECK(kind IN ('repository','local_ref','helper','temporary','session_home','process')),
 UNIQUE(company_id,ticket_id,id), UNIQUE(company_id,request_key),
 CHECK(hash=finalisation_hash_v1('artifact',canonical_json)),
 CHECK((version=1 AND predecessor_id IS NULL AND series_root_id IS NULL) OR (version>1 AND predecessor_id IS NOT NULL AND series_root_id IS NOT NULL)),
 CHECK(predecessor_id IS NULL OR predecessor_id<id), CHECK(series_root_id IS NULL OR series_root_id<id),
 FOREIGN KEY(company_id,ticket_id,predecessor_id) REFERENCES finalisation_artifacts(company_id,ticket_id,id),
 FOREIGN KEY(company_id,ticket_id,series_root_id) REFERENCES finalisation_artifacts(company_id,ticket_id,id));
CREATE TABLE IF NOT EXISTS finalisation_plans (
 id INTEGER PRIMARY KEY AUTOINCREMENT, company_id TEXT NOT NULL, ticket_id INTEGER NOT NULL REFERENCES tickets(id),
 mode TEXT NOT NULL DEFAULT 'metadata' CHECK(mode='metadata'),
 execution_authority TEXT NOT NULL DEFAULT 'none' CHECK(execution_authority='none'),
 canonical_json TEXT NOT NULL, hash TEXT NOT NULL, request_key TEXT NOT NULL,
 request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^a-f0-9]*'),
 recorded_by INTEGER NOT NULL REFERENCES staff(id), recorded_at TEXT NOT NULL,
 metadata_event_id INTEGER NOT NULL UNIQUE REFERENCES events(id), prior_plan_id INTEGER UNIQUE,
 disposition TEXT NOT NULL CHECK(disposition IN ('proposal','withdrawal')),
 UNIQUE(company_id,ticket_id,id), UNIQUE(company_id,request_key),
 CHECK(hash=finalisation_hash_v1('plan',canonical_json)), CHECK(prior_plan_id IS NULL OR prior_plan_id<id),
 FOREIGN KEY(company_id,ticket_id,prior_plan_id) REFERENCES finalisation_plans(company_id,ticket_id,id));
CREATE UNIQUE INDEX IF NOT EXISTS finalisation_plan_root ON finalisation_plans(company_id,ticket_id) WHERE prior_plan_id IS NULL;
CREATE TABLE IF NOT EXISTS finalisation_steps (
 id INTEGER PRIMARY KEY AUTOINCREMENT, company_id TEXT NOT NULL, ticket_id INTEGER NOT NULL REFERENCES tickets(id),
 mode TEXT NOT NULL DEFAULT 'metadata' CHECK(mode='metadata'),
 execution_authority TEXT NOT NULL DEFAULT 'none' CHECK(execution_authority='none'),
 canonical_json TEXT NOT NULL, hash TEXT NOT NULL, request_key TEXT NOT NULL,
 request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^a-f0-9]*'),
 recorded_by INTEGER NOT NULL REFERENCES staff(id), recorded_at TEXT NOT NULL,
 metadata_event_id INTEGER NOT NULL UNIQUE REFERENCES events(id), plan_id INTEGER NOT NULL, artifact_version_id INTEGER NOT NULL,
 step_name TEXT NOT NULL CHECK(step_name IN ('ownership_review','retention_review','merge_evidence_review','hold_review','proposed_cleanup_review')),
 attempt_no INTEGER NOT NULL CHECK(attempt_no>0), classification TEXT NOT NULL CHECK(classification IN ('simulated','blocked','note')),
 UNIQUE(company_id,ticket_id,id), UNIQUE(company_id,request_key),
 CHECK(hash=finalisation_hash_v1('step',canonical_json)),
 UNIQUE(company_id,ticket_id,plan_id,artifact_version_id,step_name,attempt_no),
 FOREIGN KEY(company_id,ticket_id,plan_id) REFERENCES finalisation_plans(company_id,ticket_id,id),
 FOREIGN KEY(company_id,ticket_id,artifact_version_id) REFERENCES finalisation_artifacts(company_id,ticket_id,id));

CREATE TRIGGER IF NOT EXISTS finalisation_artifacts_immutable_update BEFORE UPDATE ON finalisation_artifacts BEGIN SELECT RAISE(ABORT,'Immutable finalisation metadata'); END;
CREATE TRIGGER IF NOT EXISTS finalisation_artifacts_immutable_delete BEFORE DELETE ON finalisation_artifacts BEGIN SELECT RAISE(ABORT,'Immutable finalisation metadata'); END;
CREATE TRIGGER IF NOT EXISTS finalisation_artifacts_envelope BEFORE INSERT ON finalisation_artifacts BEGIN
 SELECT CASE WHEN NOT (json_extract(NEW.canonical_json,'$.company') IS NEW.company_id
 AND json_extract(NEW.canonical_json,'$.ticket') IS NEW.ticket_id AND json_extract(NEW.canonical_json,'$.actor') IS NEW.recorded_by
 AND json_extract(NEW.canonical_json,'$.request_key') IS NEW.request_key
 AND json_extract(NEW.canonical_json,'$.payload.series_root_id') IS NEW.series_root_id
AND json_extract(NEW.canonical_json,'$.payload.predecessor_id') IS NEW.predecessor_id
AND json_extract(NEW.canonical_json,'$.payload.version') IS NEW.version
AND json_extract(NEW.canonical_json,'$.payload.state') IS NEW.state
AND json_extract(NEW.canonical_json,'$.payload.kind') IS NEW.kind) THEN RAISE(ABORT,'Metadata envelope mismatch') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM events e WHERE e.id=NEW.metadata_event_id AND e.actor_id=NEW.recorded_by
   AND e.type='finalisation.metadata.artifact' AND e.entity_type='ticket' AND e.entity_id=NEW.ticket_id
   AND e.created_at=NEW.recorded_at AND json_extract(e.payload,'$.company')=NEW.company_id
   AND json_extract(e.payload,'$.hash')=NEW.hash AND json_extract(e.payload,'$.request_key')=NEW.request_key)
 THEN RAISE(ABORT,'Metadata provenance mismatch') END;
END;

CREATE TRIGGER IF NOT EXISTS finalisation_plans_immutable_update BEFORE UPDATE ON finalisation_plans BEGIN SELECT RAISE(ABORT,'Immutable finalisation metadata'); END;
CREATE TRIGGER IF NOT EXISTS finalisation_plans_immutable_delete BEFORE DELETE ON finalisation_plans BEGIN SELECT RAISE(ABORT,'Immutable finalisation metadata'); END;
CREATE TRIGGER IF NOT EXISTS finalisation_plans_envelope BEFORE INSERT ON finalisation_plans BEGIN
 SELECT CASE WHEN NOT (json_extract(NEW.canonical_json,'$.company') IS NEW.company_id
 AND json_extract(NEW.canonical_json,'$.ticket') IS NEW.ticket_id AND json_extract(NEW.canonical_json,'$.actor') IS NEW.recorded_by
 AND json_extract(NEW.canonical_json,'$.request_key') IS NEW.request_key
 AND json_extract(NEW.canonical_json,'$.payload.prior_plan_id') IS NEW.prior_plan_id
AND json_extract(NEW.canonical_json,'$.payload.disposition') IS NEW.disposition) THEN RAISE(ABORT,'Metadata envelope mismatch') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM events e WHERE e.id=NEW.metadata_event_id AND e.actor_id=NEW.recorded_by
   AND e.type='finalisation.metadata.plan' AND e.entity_type='ticket' AND e.entity_id=NEW.ticket_id
   AND e.created_at=NEW.recorded_at AND json_extract(e.payload,'$.company')=NEW.company_id
   AND json_extract(e.payload,'$.hash')=NEW.hash AND json_extract(e.payload,'$.request_key')=NEW.request_key)
 THEN RAISE(ABORT,'Metadata provenance mismatch') END;
END;

CREATE TRIGGER IF NOT EXISTS finalisation_steps_immutable_update BEFORE UPDATE ON finalisation_steps BEGIN SELECT RAISE(ABORT,'Immutable finalisation metadata'); END;
CREATE TRIGGER IF NOT EXISTS finalisation_steps_immutable_delete BEFORE DELETE ON finalisation_steps BEGIN SELECT RAISE(ABORT,'Immutable finalisation metadata'); END;
CREATE TRIGGER IF NOT EXISTS finalisation_steps_envelope BEFORE INSERT ON finalisation_steps BEGIN
 SELECT CASE WHEN NOT (json_extract(NEW.canonical_json,'$.company') IS NEW.company_id
 AND json_extract(NEW.canonical_json,'$.ticket') IS NEW.ticket_id AND json_extract(NEW.canonical_json,'$.actor') IS NEW.recorded_by
 AND json_extract(NEW.canonical_json,'$.request_key') IS NEW.request_key
 AND json_extract(NEW.canonical_json,'$.payload.plan_id') IS NEW.plan_id
AND json_extract(NEW.canonical_json,'$.payload.artifact_version_id') IS NEW.artifact_version_id
AND json_extract(NEW.canonical_json,'$.payload.step_name') IS NEW.step_name
AND json_extract(NEW.canonical_json,'$.payload.attempt_no') IS NEW.attempt_no
AND json_extract(NEW.canonical_json,'$.payload.classification') IS NEW.classification) THEN RAISE(ABORT,'Metadata envelope mismatch') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM events e WHERE e.id=NEW.metadata_event_id AND e.actor_id=NEW.recorded_by
   AND e.type='finalisation.metadata.step' AND e.entity_type='ticket' AND e.entity_id=NEW.ticket_id
   AND e.created_at=NEW.recorded_at AND json_extract(e.payload,'$.company')=NEW.company_id
   AND json_extract(e.payload,'$.hash')=NEW.hash AND json_extract(e.payload,'$.request_key')=NEW.request_key)
 THEN RAISE(ABORT,'Metadata provenance mismatch') END;
END;
CREATE TRIGGER IF NOT EXISTS finalisation_artifact_chain BEFORE INSERT ON finalisation_artifacts WHEN NEW.predecessor_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM finalisation_artifacts p WHERE p.id=NEW.predecessor_id AND p.company_id=NEW.company_id AND p.ticket_id=NEW.ticket_id
  AND p.version+1=NEW.version AND COALESCE(p.series_root_id,p.id)=NEW.series_root_id AND p.kind=NEW.kind AND p.state<>'withdrawn'
  AND NOT EXISTS(SELECT 1 FROM finalisation_artifacts c WHERE c.predecessor_id=p.id)) THEN RAISE(ABORT,'Artifact CAS conflict') END;
END;
CREATE TRIGGER IF NOT EXISTS finalisation_plan_snapshot BEFORE INSERT ON finalisation_plans BEGIN
 SELECT CASE WHEN NEW.prior_plan_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM finalisation_plans p WHERE p.id=NEW.prior_plan_id
  AND p.company_id=NEW.company_id AND p.ticket_id=NEW.ticket_id AND NOT EXISTS(SELECT 1 FROM finalisation_plans c WHERE c.prior_plan_id=p.id))
 THEN RAISE(ABORT,'Plan CAS conflict') END;
 SELECT CASE WHEN NOT (NOT EXISTS (SELECT 1 FROM json_each(NEW.canonical_json,'$.payload.artifacts') e WHERE NOT EXISTS (
    SELECT 1 FROM finalisation_artifacts a WHERE json_extract(e.value,'$.id') IS a.id AND json_extract(e.value,'$.company_id') IS a.company_id AND json_extract(e.value,'$.ticket_id') IS a.ticket_id AND json_extract(e.value,'$.mode') IS a.mode AND json_extract(e.value,'$.execution_authority') IS a.execution_authority AND json_extract(e.value,'$.canonical_json') IS a.canonical_json AND json_extract(e.value,'$.hash') IS a.hash AND json_extract(e.value,'$.request_key') IS a.request_key AND json_extract(e.value,'$.request_hash') IS a.request_hash AND json_extract(e.value,'$.recorded_by') IS a.recorded_by AND json_extract(e.value,'$.recorded_at') IS a.recorded_at AND json_extract(e.value,'$.metadata_event_id') IS a.metadata_event_id AND json_extract(e.value,'$.series_root_id') IS a.series_root_id AND json_extract(e.value,'$.predecessor_id') IS a.predecessor_id AND json_extract(e.value,'$.version') IS a.version AND json_extract(e.value,'$.state') IS a.state AND json_extract(e.value,'$.kind') IS a.kind AND a.company_id=NEW.company_id AND a.ticket_id=NEW.ticket_id
      AND a.state<>'withdrawn' AND NOT EXISTS(SELECT 1 FROM finalisation_artifacts c WHERE c.predecessor_id=a.id)))
  AND NOT EXISTS (SELECT 1 FROM json_each(NEW.canonical_json,'$.payload.units') e WHERE NOT EXISTS (
    SELECT 1 FROM review_rounds r WHERE json_extract(e.value,'$.request_event_id') IS r.request_event_id AND json_extract(e.value,'$.ticket_id') IS r.ticket_id AND json_extract(e.value,'$.round') IS r.round AND json_extract(e.value,'$.requester_id') IS r.requester_id AND json_extract(e.value,'$.reviewer_id') IS r.reviewer_id AND json_extract(e.value,'$.item_id') IS r.item_id AND json_extract(e.value,'$.source_id') IS r.source_id AND json_extract(e.value,'$.packet_json') IS r.packet_json AND json_extract(e.value,'$.result_json') IS r.result_json AND json_extract(e.value,'$.result_event_id') IS r.result_event_id AND json_extract(e.value,'$.created_at') IS r.created_at AND json_extract(e.value,'$.submitted_at') IS r.submitted_at AND json_extract(e.value,'$.superseded_at') IS r.superseded_at AND r.ticket_id=NEW.ticket_id))
  AND (SELECT COUNT(*) FROM ticket_code_refs WHERE ticket_id=NEW.ticket_id)=json_array_length(NEW.canonical_json,'$.payload.code_refs')
  AND NOT EXISTS (SELECT 1 FROM json_each(NEW.canonical_json,'$.payload.code_refs') e WHERE NOT EXISTS (
    SELECT 1 FROM ticket_code_refs r WHERE json_extract(e.value,'$.id') IS r.id AND json_extract(e.value,'$.ticket_id') IS r.ticket_id AND json_extract(e.value,'$.version') IS r.version AND json_extract(e.value,'$.repo_url') IS r.repo_url AND json_extract(e.value,'$.local_path') IS r.local_path AND json_extract(e.value,'$.branch') IS r.branch AND json_extract(e.value,'$.base_ref') IS r.base_ref AND json_extract(e.value,'$.pr_url') IS r.pr_url AND json_extract(e.value,'$.title') IS r.title AND json_extract(e.value,'$.added_by') IS r.added_by AND json_extract(e.value,'$.added_at') IS r.added_at AND json_extract(e.value,'$.updated_by') IS r.updated_by AND json_extract(e.value,'$.updated_at') IS r.updated_at AND r.ticket_id=NEW.ticket_id))) THEN RAISE(ABORT,'Stale plan snapshot') END;
END;
CREATE TRIGGER IF NOT EXISTS finalisation_step_membership BEFORE INSERT ON finalisation_steps BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM finalisation_plans p WHERE p.id=NEW.plan_id AND p.company_id=NEW.company_id AND p.ticket_id=NEW.ticket_id
  AND p.disposition='proposal' AND NOT EXISTS(SELECT 1 FROM finalisation_plans c WHERE c.prior_plan_id=p.id)
  AND p.hash=json_extract(NEW.canonical_json,'$.payload.plan_hash')
  AND (NOT EXISTS (SELECT 1 FROM json_each(p.canonical_json,'$.payload.artifacts') e WHERE NOT EXISTS (
    SELECT 1 FROM finalisation_artifacts a WHERE json_extract(e.value,'$.id') IS a.id AND json_extract(e.value,'$.company_id') IS a.company_id AND json_extract(e.value,'$.ticket_id') IS a.ticket_id AND json_extract(e.value,'$.mode') IS a.mode AND json_extract(e.value,'$.execution_authority') IS a.execution_authority AND json_extract(e.value,'$.canonical_json') IS a.canonical_json AND json_extract(e.value,'$.hash') IS a.hash AND json_extract(e.value,'$.request_key') IS a.request_key AND json_extract(e.value,'$.request_hash') IS a.request_hash AND json_extract(e.value,'$.recorded_by') IS a.recorded_by AND json_extract(e.value,'$.recorded_at') IS a.recorded_at AND json_extract(e.value,'$.metadata_event_id') IS a.metadata_event_id AND json_extract(e.value,'$.series_root_id') IS a.series_root_id AND json_extract(e.value,'$.predecessor_id') IS a.predecessor_id AND json_extract(e.value,'$.version') IS a.version AND json_extract(e.value,'$.state') IS a.state AND json_extract(e.value,'$.kind') IS a.kind AND a.company_id=p.company_id AND a.ticket_id=p.ticket_id
      AND a.state<>'withdrawn' AND NOT EXISTS(SELECT 1 FROM finalisation_artifacts c WHERE c.predecessor_id=a.id)))
  AND NOT EXISTS (SELECT 1 FROM json_each(p.canonical_json,'$.payload.units') e WHERE NOT EXISTS (
    SELECT 1 FROM review_rounds r WHERE json_extract(e.value,'$.request_event_id') IS r.request_event_id AND json_extract(e.value,'$.ticket_id') IS r.ticket_id AND json_extract(e.value,'$.round') IS r.round AND json_extract(e.value,'$.requester_id') IS r.requester_id AND json_extract(e.value,'$.reviewer_id') IS r.reviewer_id AND json_extract(e.value,'$.item_id') IS r.item_id AND json_extract(e.value,'$.source_id') IS r.source_id AND json_extract(e.value,'$.packet_json') IS r.packet_json AND json_extract(e.value,'$.result_json') IS r.result_json AND json_extract(e.value,'$.result_event_id') IS r.result_event_id AND json_extract(e.value,'$.created_at') IS r.created_at AND json_extract(e.value,'$.submitted_at') IS r.submitted_at AND json_extract(e.value,'$.superseded_at') IS r.superseded_at AND r.ticket_id=p.ticket_id))
  AND (SELECT COUNT(*) FROM ticket_code_refs WHERE ticket_id=p.ticket_id)=json_array_length(p.canonical_json,'$.payload.code_refs')
  AND NOT EXISTS (SELECT 1 FROM json_each(p.canonical_json,'$.payload.code_refs') e WHERE NOT EXISTS (
    SELECT 1 FROM ticket_code_refs r WHERE json_extract(e.value,'$.id') IS r.id AND json_extract(e.value,'$.ticket_id') IS r.ticket_id AND json_extract(e.value,'$.version') IS r.version AND json_extract(e.value,'$.repo_url') IS r.repo_url AND json_extract(e.value,'$.local_path') IS r.local_path AND json_extract(e.value,'$.branch') IS r.branch AND json_extract(e.value,'$.base_ref') IS r.base_ref AND json_extract(e.value,'$.pr_url') IS r.pr_url AND json_extract(e.value,'$.title') IS r.title AND json_extract(e.value,'$.added_by') IS r.added_by AND json_extract(e.value,'$.added_at') IS r.added_at AND json_extract(e.value,'$.updated_by') IS r.updated_by AND json_extract(e.value,'$.updated_at') IS r.updated_at AND r.ticket_id=p.ticket_id)))
  AND EXISTS(SELECT 1 FROM json_each(p.canonical_json,'$.payload.artifacts') e WHERE json_extract(e.value,'$.id')=NEW.artifact_version_id
    AND json_extract(e.value,'$.hash')=json_extract(NEW.canonical_json,'$.payload.artifact_hash')))
 THEN RAISE(ABORT,'Stale or inconsistent metadata observation') END;
 SELECT CASE WHEN NEW.attempt_no<>1+COALESCE((SELECT MAX(attempt_no) FROM finalisation_steps WHERE company_id=NEW.company_id AND ticket_id=NEW.ticket_id
  AND plan_id=NEW.plan_id AND artifact_version_id=NEW.artifact_version_id AND step_name=NEW.step_name),0)
 THEN RAISE(ABORT,'Observation attempt conflict') END;
END;

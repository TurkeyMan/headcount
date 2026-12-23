// SQLite storage for the harness. One file, WAL mode, safe for the daemon and CLI to share.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { CompanyContext, DEFAULT_COMPANY } from './company.ts';
import { FINALISATION_METADATA_SCHEMA } from './finalisation-metadata-schema.ts';
import { validateMetadataHash } from './finalisation-metadata-format.ts';
import { recordsFor } from './records.ts';

// Compatibility export; runtime consumers use their owning Harness context.
export const DATA_DIR = DEFAULT_COMPANY.home;

// This expression indexes the persisted, successful live handovers that extend record access.
export const RECORD_HANDOVER_RECIPIENT = `CASE WHEN json_valid(switch_json) THEN
  CASE WHEN COALESCE(json_extract(switch_json, '$.live_handover.given_at'), '') <> ''
    AND COALESCE(json_extract(switch_json, '$.live_handover.failure'), '') = ''
    AND json_type(switch_json, '$.live_handover.to') IN ('integer', 'real')
  THEN json_extract(switch_json, '$.live_handover.to') END
END`;

const SUBSCRIPTIONS_SCHEMA = `CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id),
  target_type TEXT NOT NULL,                   -- ticket | conversation | kb_article | project | tag | event_type | staff | forge_repo
  target TEXT NOT NULL, created_at TEXT NOT NULL,
  project_id INTEGER REFERENCES projects(id) CHECK (project_id IS NULL OR target_type='event_type')
);`;

const FORGE_WRITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS forge_write_ops (
  id INTEGER PRIMARY KEY, op TEXT NOT NULL CHECK (op IN ('push','pr_create','pr_update','pr_close','pr_comment','pr_resolve','pr_merge','issue_comment','issue_close')),
  staff_id INTEGER NOT NULL REFERENCES staff(id), session_id INTEGER, project_id INTEGER NOT NULL REFERENCES projects(id),
  ticket_id INTEGER REFERENCES tickets(id), account_id INTEGER NOT NULL, repo_id TEXT NOT NULL, worktree_id INTEGER,
  pr_number INTEGER, args TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','failed')),
  result TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS forge_write_ops_pending ON forge_write_ops(op, id) WHERE state='pending';
`;

const FORGE_ARTIFACT_SCHEMA = `
CREATE TABLE IF NOT EXISTS forge_artifact_ops (
  id INTEGER PRIMARY KEY, op TEXT NOT NULL CHECK (op IN ('runs','artifacts','releases','download','head')),
  staff_id INTEGER NOT NULL REFERENCES staff(id), session_id INTEGER, project_id INTEGER NOT NULL REFERENCES projects(id),
  account_id INTEGER NOT NULL, repo_id TEXT NOT NULL, args TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','failed')),
  result TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS forge_artifact_ops_pending ON forge_artifact_ops(op, id) WHERE state='pending';
`;

const MESSAGES_SCHEMA = `CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  author_id INTEGER REFERENCES staff(id), remote_author TEXT, remote_kind TEXT,
  body TEXT NOT NULL, created_at TEXT NOT NULL,
  CHECK ((author_id IS NOT NULL AND remote_author IS NULL AND remote_kind IS NULL)
      OR (author_id IS NULL AND remote_author IS NOT NULL AND remote_kind IS NOT NULL AND remote_kind IN ('agent','human')))
);`;

const SCHEMA = `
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
${MESSAGES_SCHEMA}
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
${FORGE_WRITE_SCHEMA}
-- Agents' reads of CI runs, artifacts, releases and review PR heads, and their downloads, through a linked repository's forge
-- account. Tools queue them for the Host, which alone holds credentials; result is what forge_artifact_status returns.
${FORGE_ARTIFACT_SCHEMA}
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
${SUBSCRIPTIONS_SCHEMA}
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
${FINALISATION_METADATA_SCHEMA}
`;

export const now = () => new Date().toISOString();

type P = string | number | null;

export class DB {
  raw: DatabaseSync;
  private depth = 0;

  readonly context: CompanyContext;

  constructor(pathOrContext?: string | CompanyContext) {
    this.context = pathOrContext instanceof CompanyContext ? pathOrContext : DEFAULT_COMPANY;
    let path = typeof pathOrContext === 'string' ? pathOrContext : undefined;
    if (!path) {
      mkdirSync(this.context.home, { recursive: true });
      path = this.context.dbPath;
    }
    this.raw = new DatabaseSync(path);
    try {
      // Install the busy handler before WAL can contend with another opener/writer.
      this.raw.exec('PRAGMA busy_timeout = 5000');
      // SQLite can return SQLITE_BUSY immediately when changing journal mode,
      // even with a busy handler. Bound retries to the same five-second budget.
      const deadline = performance.now() + 5000;
      const wait = new Int32Array(new SharedArrayBuffer(4));
      for (;;) {
        this.raw.exec(`PRAGMA busy_timeout = ${Math.max(1, Math.ceil(deadline - performance.now()))}`);
        try {
          this.raw.exec('PRAGMA journal_mode = WAL');
          break;
        } catch (error) {
          const remaining = deadline - performance.now();
          if ((((error as { errcode?: number }).errcode ?? 0) & 255) !== 5 || remaining <= 0) throw error;
          Atomics.wait(wait, 0, 0, Math.min(25, remaining));
        }
      }
      this.raw.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      this.raw.function('finalisation_hash_v1', { deterministic: true }, (kind, json) => {
        if (typeof kind !== 'string' || typeof json !== 'string') throw Error('Invalid metadata hash input');
        return validateMetadataHash(kind, json);
      });
      this.dropPositionSlugConstraint();
      this.migrateMessageAuthors();
      // Take the write lock before any schema inspection: a waiting opener must
      // observe the previous initializer's committed migrations, not stale columns.
      this.tx(() => {
        // Codex threads were recorded before Claude sessions were: keep them, now marked as Codex.
        if (this.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='codex_threads'")
            && !this.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_threads'"))
          this.raw.exec(`DROP INDEX IF EXISTS codex_threads_staff; DROP INDEX IF EXISTS codex_threads_pending;
            ALTER TABLE codex_threads RENAME TO native_threads;
            ALTER TABLE native_threads ADD COLUMN runtime TEXT NOT NULL DEFAULT 'codex' CHECK(runtime IN ('codex','claude'));`);
        this.raw.exec(SCHEMA);
        const forgeOps = this.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name='forge_write_ops'")!;
        // SQLite cannot widen a CHECK in place. Keep existing queued operations under the combined schema.
        if (!forgeOps.sql.includes("'pr_close'")) {
          this.raw.exec('DROP INDEX forge_write_ops_pending; ALTER TABLE forge_write_ops RENAME TO forge_write_ops_legacy;');
          this.raw.exec(FORGE_WRITE_SCHEMA);
          this.raw.exec('INSERT INTO forge_write_ops SELECT * FROM forge_write_ops_legacy; DROP TABLE forge_write_ops_legacy;');
        }
        const artifactOps = this.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name='forge_artifact_ops'")!;
        if (!artifactOps.sql.includes("'head'")) {
          this.raw.exec('DROP INDEX forge_artifact_ops_pending; ALTER TABLE forge_artifact_ops RENAME TO forge_artifact_ops_legacy;');
          this.raw.exec(FORGE_ARTIFACT_SCHEMA);
          this.raw.exec('INSERT INTO forge_artifact_ops SELECT * FROM forge_artifact_ops_legacy; DROP TABLE forge_artifact_ops_legacy;');
        }
        this.raw.exec("CREATE INDEX IF NOT EXISTS forge_head_expiry ON forge_artifact_ops(json_extract(args,'$.expires')) WHERE op='head'");
        this.ensureColumn('forge_issue_comments', 'self_authored', 'INTEGER NOT NULL DEFAULT 0');
        this.ensureColumn('forge_issues', 'repo_seen', 'INTEGER NOT NULL DEFAULT 1');
        this.ensureColumn('forge_issue_comments', 'repo_seen', 'INTEGER NOT NULL DEFAULT 1');
        this.ensureColumn('forge_issue_comments', 'ticket_link_id', 'INTEGER');
        this.ensureColumn('forge_accounts', 'github_login', 'TEXT');
        this.ensureColumn('forge_accounts', 'label', 'TEXT');
        this.ensureColumn('forge_project_repositories', 'access', "TEXT NOT NULL DEFAULT 'read_write' CHECK (access IN ('read_write','read_only'))");
        // Saved opt-ins made before Serve enforced the gate need fresh manager confirmation.
        this.ensureColumn('forge_ci_projects', 'enforced', 'INTEGER NOT NULL DEFAULT 0 CHECK (enforced IN (0,1))');
        this.ensureColumn('context', 'summary', "TEXT NOT NULL DEFAULT ''");
        if (this.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='forge_connections'")) {
          // The singleton recorded company approvals, but had no evidence of project ownership.
          this.raw.exec(`INSERT INTO forge_accounts
            (id,provider,authority,installation_id,credential_ref,generation,state,detail,updated_by,updated_at)
            SELECT id,provider,authority,installation_id,credential_ref,generation+1,
              CASE WHEN credential_ref IS NULL THEN 'disconnected' ELSE 'staged' END,
              CASE WHEN credential_ref IS NULL THEN 'Disconnected by a manager.' ELSE 'Awaiting broker verification.' END,
              updated_by,updated_at FROM forge_connections WHERE installation_id IS NOT NULL;
            INSERT INTO forge_account_repositories (account_id,repo_id,name,base)
              SELECT a.id,r.repo_id,r.name,r.base FROM forge_repositories r JOIN forge_accounts a ON a.id=1;
            INSERT INTO forge_account_ci_requirements (account_id,repo_id,name,publisher)
              SELECT a.id,r.repo_id,r.name,r.publisher FROM forge_ci_requirements r JOIN forge_accounts a ON a.id=1;
            DROP TABLE forge_ci_requirements;
            DROP TABLE forge_repositories;
            DROP TABLE forge_connections;`);
        }
        if (!this.all<{ name: string }>('PRAGMA table_info(subscriptions)').some(c => c.name === 'project_id')) {
          this.raw.exec('ALTER TABLE subscriptions RENAME TO subscriptions_legacy');
          this.raw.exec(SUBSCRIPTIONS_SCHEMA);
          this.raw.exec(`INSERT INTO subscriptions (id, staff_id, target_type, target, created_at)
            SELECT id, staff_id, target_type, target, created_at FROM subscriptions_legacy;
            DROP TABLE subscriptions_legacy;`);
        }
        this.ensureColumn('subscriptions', 'unassigned_only', "INTEGER NOT NULL DEFAULT 0 CHECK (unassigned_only=0 OR (unassigned_only=1 AND target_type='event_type' AND target='ticket.created'))");
        this.raw.exec(`DROP INDEX IF EXISTS subscriptions_global;
          DROP INDEX IF EXISTS subscriptions_project;
          CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_global_filter
          ON subscriptions(target_type, target, staff_id, unassigned_only) WHERE project_id IS NULL;
          CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_project_filter
          ON subscriptions(target_type, target, project_id, staff_id, unassigned_only) WHERE project_id IS NOT NULL;`);
        // columns added after the first release
        this.ensureColumn('positions', 'account_id', 'INTEGER REFERENCES accounts(id)');
        this.ensureColumn('positions', 'worker_models', 'TEXT'); // optional suitable-model list; inside serialized initialization
        this.ensureColumn('positions', 'worker_model_pairs', 'TEXT'); // exact account/model choices for worker pools
        this.ensureActivePositionSlugs();
        this.ensureColumn('positions', 'network', 'INTEGER'); // T-8: NULL inherits (on), 0 off, 1 on; HARNESS_CODEX_NETWORK=off still wins
        this.ensureColumn('positions', 'project_id', 'INTEGER REFERENCES projects(id)'); // T-2: the role's project; NULL = company-wide
        this.ensureColumn('positions', 'codex_sandbox', 'TEXT'); // NULL inherits the Serve default
        this.ensureColumn('positions', 'cross_company_send', 'INTEGER NOT NULL DEFAULT 0 CHECK (cross_company_send IN (0,1))');
        this.ensureColumn('positions', 'exhaustion_migration', 'TEXT'); // NULL/off: wait on an exhausted account; 'swap' or 'handover' moves queued work
        this.ensureColumn('staff', 'model', 'TEXT');
        this.ensureColumn('staff', 'effort', 'TEXT');
        // D-16/T-83: future explicit names bypass legacy worker-name shortening. Prior intent is unknown.
        this.ensureColumn('staff', 'name_custom', 'INTEGER NOT NULL DEFAULT 0');
        this.ensureColumn('staff', 'account_id', 'INTEGER REFERENCES accounts(id)');
        this.ensureColumn('staff', 'broadcast_wake', 'INTEGER NOT NULL DEFAULT 0');
        this.ensureColumn('staff', 'admin_retired_at', 'TEXT'); // explicit retirement never revives automatically
        this.ensureColumn('staff', 'deleted_at', 'TEXT'); // T-237: the row is the worker's tombstone ("Deleted worker"); its old handle is in reserved_handles
        this.ensureColumn('staff', 'start_error', 'TEXT');      // T-222: why the host last failed to start this agent; cleared by the next start
        this.ensureColumn('staff', 'start_error_at', 'TEXT');
        this.ensureColumn('sessions', 'model', 'TEXT');
        this.ensureColumn('sessions', 'effort', 'TEXT');
        this.ensureColumn('sessions', 'account_id', 'INTEGER REFERENCES accounts(id)');
        this.ensureColumn('accounts', 'usage_json', 'TEXT');   // last reading of identity, limits and models
        this.ensureColumn('accounts', 'usage_at', 'TEXT');
        this.ensureColumn('accounts', 'default_model', 'TEXT');
        this.ensureColumn('accounts', 'disabled_at', 'TEXT');   // T-234: kept as history, never selected while set
        this.ensureColumn('accounts', 'disabled_reason', 'TEXT');
        this.ensureColumn('accounts', 'plan', 'TEXT');             // Antigravity sign-ins: a preset plan id or 'custom'
        this.ensureColumn('accounts', 'plan_usd_month', 'REAL');   // custom plans only
        this.ensureColumn('accounts', 'parent_account_id', 'INTEGER REFERENCES accounts(id)');
        this.raw.exec('CREATE UNIQUE INDEX IF NOT EXISTS accounts_companion_parent ON accounts(parent_account_id) WHERE parent_account_id IS NOT NULL');
        this.ensureColumn('requests', 'working_on', "TEXT NOT NULL DEFAULT ''");   // what the asker is in the middle of
        this.ensureColumn('requests', 'refs', "TEXT NOT NULL DEFAULT '[]'");   // tickets, conversations, articles the decider may need to open
        this.ensureColumn('requests', 'why_yours', "TEXT NOT NULL DEFAULT ''");   // why the asker cannot settle it themselves
        this.ensureColumn('requests', 'conversation_id', 'INTEGER REFERENCES conversations(id)');   // the side-chat for questions before deciding
        this.ensureColumn('sessions', 'runtime', 'TEXT');
        this.run(`UPDATE conversations SET kind='chat' WHERE kind IN ('dm','group','conference')`);   // claude | codex, fixed at first run
        this.ensureColumn('sessions', 'token', 'TEXT');     // lets this session's out-of-process tool server prove who it is
        this.ensureColumn('tickets', 'label', 'TEXT');      // D-5: optional 1–2 word label shown beside people in the UI; null falls back to a trimmed title
        this.ensureColumn('sessions', 'usage_mark', 'TEXT');   // T-41: the runtime's last running totals (JSON), to take each turn's rise from
        this.ensureColumn('sessions', 'prompt_convs', "TEXT NOT NULL DEFAULT '[]'");   // T-41: conversations whose notices are in the pending prompt
        this.ensureColumn('sessions', 'pause_now', 'INTEGER NOT NULL DEFAULT 0');   // T-43: a "Pause now" the host has yet to carry out (stop the running turn)
        this.ensureColumn('sessions', 'interrupt_by', 'INTEGER');   // who asked the host to stop the running turn and leave the session idle; cleared when the turn ends
        this.ensureColumn('sessions', 'active_prompt', 'TEXT');   // T-66: JSON { text, convs } retained until the turn outcome commits
        this.ensureColumn('sessions', 'private_broadcast', 'INTEGER NOT NULL DEFAULT 0');
        this.ensureColumn('sessions', 'first_prompt_state', 'INTEGER NOT NULL DEFAULT 0'); // 0 unprepared, 1 prepared in flight/queued, 2 settled
        for (const table of ['projects', 'staff', 'sessions']) {
          this.ensureColumn(table, 'additional_workdirs', "TEXT NOT NULL DEFAULT '[]'");
          this.ensureColumn(table, 'workdirs_version', 'INTEGER NOT NULL DEFAULT 0');
        }
        this.ensureColumn('sessions', 'role_workdir_ids', "TEXT NOT NULL DEFAULT '[]'");
        this.ensureColumn('projects', 'startup_guidance', "TEXT NOT NULL DEFAULT ''");
        this.ensureColumn('startup_guidance', 'review_criteria', "TEXT NOT NULL DEFAULT '[]'");   // T-245: ordered [{id,text}] every review must answer
        this.ensureColumn('projects', 'review_criteria', "TEXT NOT NULL DEFAULT '[]'");
        this.ensureColumn('positions', 'review_criteria', "TEXT NOT NULL DEFAULT '[]'");
        this.ensureColumn('review_rounds', 'criteria_json', 'TEXT');   // T-245: the criteria snapshot this round is judged against
        this.ensureColumn('projects', 'rebase_behind_limit', 'INTEGER');   // T-247: overrides company pr.rebase_behind_limit; NULL inherits, 0 is off
        this.ensureColumn('forge_accounts', 'access', "TEXT NOT NULL DEFAULT 'read_only' CHECK (access IN ('read_only','read_write'))");
        this.ensureColumn('managed_worktrees', 'pushed_branch', 'TEXT');
        this.ensureColumn('managed_worktrees', 'pushed_head', 'TEXT');
        this.ensureColumn('notices', 'claimed_session', 'INTEGER');   // delivery ownership, not the addressee (D-1)
        this.ensureColumn('notices', 'broadcast_pending', 'INTEGER NOT NULL DEFAULT 0');
        // Runtime delivery, apart from host bookkeeping: the session whose prompt carries the text, and when a runtime took it in.
        this.ensureColumn('notices', 'carried_session', 'INTEGER');
        this.ensureColumn('notices', 'received_session', 'INTEGER');
        this.ensureColumn('notices', 'received_at', 'TEXT');
        this.ensureColumn('notices', 'received_ref', 'TEXT');   // JSON: where the accepted text lands in the session record
        this.raw.exec('CREATE INDEX IF NOT EXISTS notices_carried ON notices(carried_session) WHERE carried_session IS NOT NULL AND received_at IS NULL');
        this.raw.exec('CREATE INDEX IF NOT EXISTS notices_received ON notices(received_session) WHERE received_session IS NOT NULL');
        this.raw.exec('CREATE INDEX IF NOT EXISTS notices_broadcast_pending ON notices(staff_id) WHERE broadcast_pending=1');
        this.ensureColumn('items', 'reviewer_id', 'INTEGER REFERENCES staff(id)');   // T-36 / D-4: set on a ticket's review check: who reviews it (review_request routes rounds back to them)
        this.ensureColumn('items', 'landing_approval_id', 'INTEGER REFERENCES events(id)');
        this.ensureColumn('landings', 'approval_event_id', 'INTEGER REFERENCES events(id)');
        this.ensureColumn('landings', 'rebase_assertion_id', 'INTEGER REFERENCES events(id)');
        this.ensureColumn('landings', 'review_base_id', 'TEXT');
        this.ensureColumn('landings', 'sync_destination', 'TEXT');
        this.ensureColumn('landings', 'sync_state', 'TEXT');
        this.ensureColumn('landings', 'sync_detail', 'TEXT');
        this.ensureColumn('requests', 'kind', "TEXT NOT NULL DEFAULT 'decision'");   // T-56: decision | assistance (the human does something; options are its outcomes)
        this.ensureColumn('sessions', 'switch_json', 'TEXT');   // T-7: a model/account change or handover waiting to be applied, and how the session came to be (JSON)
        this.raw.exec(`CREATE INDEX IF NOT EXISTS sessions_record_owner ON sessions(staff_id, id);
          CREATE INDEX IF NOT EXISTS sessions_record_handover ON sessions((${RECORD_HANDOVER_RECIPIENT}), id)
            WHERE (${RECORD_HANDOVER_RECIPIENT}) IS NOT NULL;
          CREATE INDEX IF NOT EXISTS staff_record_manager ON staff(manager_id);
          CREATE INDEX IF NOT EXISTS positions_reports_to ON positions(reports_to);`);
        this.ensureColumn('sessions', 'import_source', 'TEXT');
        this.ensureColumn('sessions', 'import_fork', 'TEXT');
        this.ensureColumn('sessions', 'import_account_id', 'INTEGER');
        this.ensureColumn('sessions', 'import_provider', 'TEXT');
        this.ensureColumn('sessions', 'import_profile', 'TEXT');
        this.ensureColumn('sessions', 'import_pending', 'INTEGER NOT NULL DEFAULT 0');
        this.ensureColumn('sessions', 'import_ancestor', 'INTEGER NOT NULL DEFAULT 0');
        this.ensureColumn('sessions', 'launch_cwd', 'TEXT');
        if (path === this.context.dbPath)
          recordsFor(this.context).recoverImports(id => !!this.get('SELECT 1 FROM sessions WHERE id=?', id));
        this.raw.exec(`DROP INDEX IF EXISTS session_import_source;
          CREATE UNIQUE INDEX IF NOT EXISTS session_import_reservation ON sessions(import_provider,import_source)
          WHERE import_source IS NOT NULL AND (import_pending=0 OR status<>'done');`);
        this.ensureColumn('sessions', 'home_removed_at', 'TEXT');
        // The native profile fingerprint the session's last turn ran its native session in: a revival reopens it only there.
        this.ensureColumn('sessions', 'native_profile', 'TEXT');
        // Clear legacy retention even on databases that already track home removal.
        this.run("UPDATE sessions SET keep_home=0 WHERE keep_home<>0 AND status IN ('done','failed')");
        this.ensureColumn('sessions', 'workdirs_told', 'TEXT');
        this.ensureColumn('sessions', 'network_told', 'TEXT');   // T-8: the network label last announced to the agent; a change is announced in the next turn
        // T-57: a database made by an earlier cut of the usage tables lacks these; the archive indexes need them, so they come after
        for (const t of ['usage_samples', 'usage_resets']) {
          this.ensureColumn(t, 'account_name', "TEXT NOT NULL DEFAULT ''");
          this.ensureColumn(t, 'provider', "TEXT NOT NULL DEFAULT ''");
          this.run(`UPDATE ${t} SET account_name=COALESCE((SELECT name FROM accounts a WHERE a.id=${t}.account_id), account_name),
            provider=COALESCE((SELECT provider FROM accounts a WHERE a.id=${t}.account_id), provider) WHERE account_name='' OR provider=''`);
        }
        this.ensureColumn('usage_resets', 'awaiting_schedule', 'INTEGER NOT NULL DEFAULT 0');
        // T-281: per-turn cache telemetry, for studying cache writes against idle gaps and wake causes. NULL = not reported / before T-281.
        this.ensureColumn('ledger', 'started_at', 'TEXT');          // when the host claimed the turn (`at` is when it finished)
        this.ensureColumn('ledger', 'idle_gap_s', 'INTEGER');       // started_at minus the session's previous ledger `at`; NULL on its first row
        this.ensureColumn('ledger', 'wake', 'TEXT');                // JSON array of wake-cause tags (WAKE_CAUSES); queued prompts merge, so several
        this.ensureColumn('ledger', 'cache_write_5m', 'INTEGER');   // Claude main loop only (result.usage.cache_creation); NULL for Codex
        this.ensureColumn('ledger', 'cache_write_1h', 'INTEGER');
        this.ensureColumn('ledger', 'first_cache_read', 'INTEGER'); // the turn's first main-thread model call: the honest warm/cold probe on wake
        this.ensureColumn('ledger', 'first_cache_write', 'INTEGER');
        this.ensureColumn('ledger', 'context_tokens', 'INTEGER');   // the last main-thread call's whole prompt + output: what a resume re-sends
        this.ensureColumn('ledger', 'last_call_at', 'TEXT');        // when the last main-thread model response arrived: the cache-expiry anchor
        this.ensureColumn('sessions', 'prompt_wake', "TEXT NOT NULL DEFAULT '[]'");   // T-281: wake causes of the pending prompt, merged like prompt_convs
        // Early T-57 tables required account_id. Archive detachment needs NULL; SQLite cannot relax a column in place.
        this.tx(() => {
          for (const table of ['usage_samples', 'usage_resets']) {
            if (!this.all<{ name: string; notnull: number }>(`PRAGMA table_info(${table})`).some(c => c.name === 'account_id' && c.notnull)) continue;
            const original = this.get<{ sql: string }>('SELECT sql FROM sqlite_master WHERE type=\'table\' AND name=?', table)!.sql;
            const replacement = original.replace(new RegExp(`CREATE TABLE (?:IF NOT EXISTS )?${table}`, 'i'), `CREATE TABLE ${table}_nullable`)
              .replace(/account_id\s+INTEGER\s+NOT\s+NULL/i, 'account_id INTEGER');
            this.raw.exec(replacement);
            this.raw.exec(`INSERT INTO ${table}_nullable SELECT * FROM ${table}; DROP TABLE ${table}; ALTER TABLE ${table}_nullable RENAME TO ${table};`);
          }
        });
        // A legacy-table rebuild drops its indexes. Create these only after columns and constraints have migrated.
        this.raw.exec(`CREATE INDEX IF NOT EXISTS usage_samples_window ON usage_samples(account_id,window_key,id);
          CREATE INDEX IF NOT EXISTS usage_samples_time ON usage_samples(sampled_at);
          CREATE INDEX IF NOT EXISTS usage_resets_window ON usage_resets(account_id,window_key,id);
          CREATE INDEX IF NOT EXISTS usage_samples_archive ON usage_samples(account_id,account_name,provider,window_key,id);
          CREATE INDEX IF NOT EXISTS usage_resets_archive ON usage_resets(account_id,account_name,provider,window_key,id);`);
        // Preserve every recoverable identity, including deleted accounts whose history survives.
        // Reopening may raise the mark (e.g. after an import), but must never lower it.
        this.tx(() => {
          let high = this.get<{ id: number }>(`SELECT COALESCE(MAX(id),0) id FROM (
            SELECT MAX(id) id FROM accounts UNION ALL SELECT MAX(account_id) FROM positions
            UNION ALL SELECT MAX(account_id) FROM staff UNION ALL SELECT MAX(account_id) FROM sessions
            UNION ALL SELECT MAX(account_id) FROM ledger UNION ALL SELECT MAX(account_id) FROM usage_samples
            UNION ALL SELECT MAX(account_id) FROM usage_resets
            UNION ALL SELECT MAX(entity_id) FROM events WHERE entity_type='account'
            UNION ALL SELECT MAX(entity_id) FROM taggings WHERE entity_type='account'
            UNION ALL SELECT MAX(from_id) FROM links WHERE from_type='account'
            UNION ALL SELECT MAX(to_id) FROM links WHERE to_type='account'
          )`)!.id;
          // T-7 adds this column. Do not require it on installations that have not adopted switching.
          if (this.all<{ name: string }>('PRAGMA table_info(sessions)').some(c => c.name === 'switch_json')) {
            for (const row of this.all<{ switch_json: string }>('SELECT switch_json FROM sessions WHERE switch_json IS NOT NULL')) {
              let state: any;
              try { state = JSON.parse(row.switch_json); } catch { continue; } // corrupt JSON has no trustworthy identity
              for (const id of [state?.pending?.account_id, state?.handover?.account_id])
                if (Number.isSafeInteger(id) && id > high) high = id;
            }
          }
          this.run(`INSERT INTO account_id_sequence (singleton,last_id) VALUES (1,?)
            ON CONFLICT(singleton) DO UPDATE SET last_id=MAX(last_id,excluded.last_id)`, high);
        });
      });
    } catch (error) {
      this.raw.close();
      throw error;
    }
  }

  /** Allocate and insert together under the SQLite write lock; failed inserts roll back the mark too. */
  insertAccount(name: string, provider: string, kind: string, value: string, note: string, createdAt: string, defaultModel: string | null = null): number {
    return this.tx(() => {
      const id = this.get<{ last_id: number }>('SELECT last_id FROM account_id_sequence WHERE singleton=1')!.last_id + 1;
      if (!Number.isSafeInteger(id)) throw new Error('Account ID space exhausted');
      this.run('UPDATE account_id_sequence SET last_id=? WHERE singleton=1', id);
      this.run('INSERT INTO accounts (id,name,provider,kind,value,note,created_at,default_model) VALUES (?,?,?,?,?,?,?,?)', id, name, provider, kind, value, note, createdAt, defaultModel);
      return id;
    });
  }

  /**
   * Older databases declared positions.slug UNIQUE, which kept a deleted role's slug forever. SQLite cannot drop a column
   * constraint, so rebuild the table with the same columns, rows and IDs. Seats, sessions and other rows refer to roles by
   * ID and stay attached. Foreign keys must be off to drop a referenced table, and that can only change outside a transaction.
   */
  private dropPositionSlugConstraint() {
    const legacy = () => this.all<{ name: string; origin: string }>('PRAGMA index_list(positions)').some(index => index.origin === 'u' &&
      this.all<{ name: string }>(`PRAGMA index_info("${index.name}")`).map(column => column.name).join() === 'slug');
    if (!legacy()) return;
    this.raw.exec('PRAGMA foreign_keys = OFF');
    try {
      this.tx(() => {
        if (!legacy()) return;   // another opener migrated it while this one waited for the lock
        const original = this.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='positions'")!.sql;
        const header = /^CREATE TABLE (?:IF NOT EXISTS )?"?positions"?\s*\(/i, unique = /\bslug\s+TEXT\s+UNIQUE\b/i;
        if (!header.test(original) || !unique.test(original)) throw new Error('Unrecognised positions table; cannot free the slugs of deleted roles.');
        this.raw.exec(original.replace(header, 'CREATE TABLE positions_rebuild (').replace(unique, 'slug TEXT'));
        this.raw.exec(`INSERT INTO positions_rebuild SELECT * FROM positions;
          DROP TABLE positions;
          ALTER TABLE positions_rebuild RENAME TO positions;`);
        this.ensureActivePositionSlugs();
        const broken = this.all<{ table: string; parent: string }>('PRAGMA foreign_key_check').filter(row => row.parent === 'positions' || row.table === 'positions');
        if (broken.length) throw new Error(`Rebuilding positions would break ${broken.length} reference(s) from ${[...new Set(broken.map(row => row.table))].join(', ')}.`);
      });
    } finally {
      this.raw.exec('PRAGMA foreign_keys = ON');
    }
  }

  // A peer author has no local staff row. Keep IDs intact for attachments, read cursors and FTS.
  private migrateMessageAuthors() {
    const legacy = () => this.all<{ name: string; notnull: number }>('PRAGMA table_info(messages)')
      .some(column => column.name === 'author_id' && column.notnull === 1);
    if (!legacy()) return;
    this.raw.exec('PRAGMA foreign_keys = OFF');
    try {
      this.tx(() => {
        if (!legacy()) return;
        this.raw.exec(MESSAGES_SCHEMA.replace('IF NOT EXISTS messages', 'messages_rebuild'));
        this.raw.exec(`INSERT INTO messages_rebuild (id,conversation_id,author_id,body,created_at)
          SELECT id,conversation_id,author_id,body,created_at FROM messages;
          DROP TABLE messages;
          ALTER TABLE messages_rebuild RENAME TO messages;`);
        if (this.all<{ parent: string; table: string }>('PRAGMA foreign_key_check')
          .some(row => row.parent === 'messages' || row.table === 'messages'))
          throw new Error('Rebuilding messages would break existing references.');
      });
    } finally {
      this.raw.exec('PRAGMA foreign_keys = ON');
    }
  }

  private ensureActivePositionSlugs() {
    this.ensureColumn('positions', 'deleted_at', 'TEXT');
    this.raw.exec('CREATE UNIQUE INDEX IF NOT EXISTS positions_active_slug ON positions(slug) WHERE deleted_at IS NULL');
  }

  private ensureColumn(table: string, column: string, decl: string) {
    if (!this.all<{ name: string }>(`PRAGMA table_info(${table})`).some(c => c.name === column)) this.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  }

  run(sql: string, ...p: P[]) { return this.raw.prepare(sql).run(...p); }
  insert(sql: string, ...p: P[]): number { return Number(this.run(sql, ...p).lastInsertRowid); }
  insertSession(sql: string, ...p: P[]): number {
    return this.tx(() => {
      const id = this.insert(sql, ...p);
      // A newly allocated ID had no committed session. Remove a marked import left by a rolled-back writer
      // before any session can adopt that ID, including ordinary starts, handovers and pilot sessions.
      recordsFor(this.context).discardInterruptedImport(id);
      return id;
    });
  }
  get<T = any>(sql: string, ...p: P[]): T | undefined { return this.raw.prepare(sql).get(...p) as T | undefined; }
  all<T = any>(sql: string, ...p: P[]): T[] { return this.raw.prepare(sql).all(...p) as T[]; }

  /** Run fn in a transaction; nested calls join the outer one. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.raw.exec('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const r = fn();
      this.raw.exec('COMMIT');
      return r;
    } catch (e) {
      this.raw.exec('ROLLBACK');
      throw e;
    } finally {
      this.depth--;
    }
  }
}

/** Turn free text into a safe FTS5 query (any-word match, ranked). */
export function ftsQuery(text: string): string {
  const words = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(words)].map(w => `"${w}"`).join(' OR ');
}

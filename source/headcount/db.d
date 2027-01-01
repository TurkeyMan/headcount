/// SQLite storage. One file per company, WAL mode, safe for several processes to share.
module headcount.db;

import core.thread : Thread;
import core.time : MonoTime, msecs, Duration;
import std.algorithm : any, canFind, map, max, min;
import std.array : array, join, replace;
import std.conv : to;
import std.datetime : Clock, SysTime, UTC;
import std.file : mkdirRecurse;
import std.format : format;
import std.regex : regex, matchFirst, matchAll, replaceFirst;
import std.sumtype : SumType, match;
import std.traits : hasAliasing, isIntegral, isFloatingPoint, isSomeString;
import std.typecons : Nullable;

import d2sqlite3 : Database, Statement, SqliteException, SqliteType, ResultRange, Row;
import vibe.data.json : Json, parseJsonString;

import headcount.company.context : CompanyContext;
import headcount.id : isId;
import headcount.remembered : Remembered, Touches;

private enum SCHEMA = import("schema.sql");
private enum SUBSCRIPTIONS_SCHEMA = import("subscriptions.sql");
private enum FORGE_WRITE_SCHEMA = import("forge_write_ops.sql");
private enum FORGE_ARTIFACT_SCHEMA = import("forge_artifact_ops.sql");
private enum INDEXES = import("indexes.sql");
private enum MESSAGES_SCHEMA = import("messages.sql");

/// The staff ID a session's record was handed to by a live handover that succeeded; NULL otherwise. Indexed, so written the same everywhere.
enum RECORD_HANDOVER_RECIPIENT = `CASE WHEN json_valid(switch_json) THEN
  CASE WHEN COALESCE(json_extract(switch_json, '$.live_handover.given_at'), '') <> ''
    AND COALESCE(json_extract(switch_json, '$.live_handover.failure'), '') = ''
    AND json_type(switch_json, '$.live_handover.to') IN ('integer', 'real')
  THEN json_extract(switch_json, '$.live_handover.to') END
END`;

/// The current time as text, in the format every timestamp column uses.
string now()
{
    return Clock.currTime(UTC()).timestamp;
}

/// A time as the text timestamp columns hold: ISO-8601, UTC, always with milliseconds, so that text order is time order.
string timestamp(SysTime t)
{
    t = t.toUTC;
    return format("%04d-%02d-%02dT%02d:%02d:%02d.%03dZ", t.year, cast(int) t.month, t.day, t.hour, t.minute, t.second,
        t.fracSecs.total!"msecs");
}

/// The time an ISO-8601 timestamp or date names; null when the text is not one.
Nullable!SysTime parseTime(string iso)
{
    if (iso.length < 10) return Nullable!SysTime.init;
    try return Nullable!SysTime(SysTime.fromISOExtString(iso.length == 10 ? iso ~ "T00:00:00Z" : iso).toUTC);
    catch (Exception) return Nullable!SysTime.init;
}

/**
 * A bound SQL parameter. A string always binds as text, even when empty or a null slice, because D
 * does not reliably tell the two apart; NULL is `null`, `P(null)` or an empty `Nullable`.
 */
struct P
{
    SumType!(typeof(null), long, double, string) value;

    this(typeof(null)) { value = null; }
    this(T)(T v) if (isIntegral!T || is(immutable T == immutable bool)) { value = cast(long) v; }
    this(T)(T v) if (isFloatingPoint!T) { value = cast(double) v; }
    this(T)(T v) if (isSomeString!T && !is(T == enum)) { value = v.length ? v.to!string : ""; }
    this(T)(T v) if (is(T == enum) && is(T : string)) { value = cast(string) v; }
    this(T)(T v) if (isId!T) { value = v.value; }
    this(T)(Nullable!T v) { if (v.isNull) value = null; else value = P(v.get).value; }
    this(Json v)
    {
        final switch (v.type)
        {
        case Json.Type.undefined, Json.Type.null_: value = null; break;
        case Json.Type.bool_: value = cast(long) v.get!bool; break;
        case Json.Type.int_: value = v.get!long; break;
        case Json.Type.bigInt: value = v.to!long; break;
        case Json.Type.float_: value = v.get!double; break;
        case Json.Type.string: value = v.get!string; break;
        case Json.Type.array, Json.Type.object: throw new Exception("Cannot bind a JSON container");
        }
    }
}

/// What a write changed.
struct RunResult
{
    long changes;
    long lastInsertRowid;
}

/// Flatten call arguments into parameters. A `P[]` argument is spread in place.
private P[] params(Args...)(Args args)
{
    P[] r;
    static foreach (i, A; Args)
    {
        static if (is(A == typeof(null))) r ~= P(null);
        else static if (is(A : const(P)[])) r ~= args[i];
        else static if (is(A == P)) r ~= args[i];
        else r ~= P(args[i]);
    }
    return r;
}

/// True when a `get` found a row.
bool found(Json row)
{
    return row.type != Json.Type.undefined;
}

/// How much work a database has done since it was opened.
struct Work
{
    ulong statements;
    Duration time;
}

final class DB
{
    Database raw;
    CompanyContext context;
    private int depth;

    /// Statements run and the time they took, so that a caller can tell what one request cost.
    Work work;

    /// A statement that takes at least this long is written to the error stream with its text. Negative: none.
    static long slowMs = -1;

    private struct Timed
    {
        DB db;
        string sql;
        MonoTime started;

        @disable this(this);

        ~this()
        {
            const took = MonoTime.currTime - started;
            db.work.statements++;
            db.work.time += took;
            if (slowMs >= 0 && took.total!"msecs" >= slowMs)
            {
                import std.stdio : stderr;
                import std.string : strip;

                stderr.writefln("sql %s ms: %s", took.total!"usecs" / 1000.0, sql.strip.length > 300 ? sql.strip[0 .. 300] : sql.strip);
            }
        }
    }

    private Timed timed(string sql) => Timed(this, sql, MonoTime.currTime);

    /// Hash function behind the `finalisation_hash_v1` CHECK constraints: (kind, canonical JSON) → hex digest.
    static string function(string kind, string json) metadataHash;

    /// Open the company's database, creating its home if needed.
    this(CompanyContext context)
    {
        mkdirRecurse(context.home);
        this(context.dbPath, context);
    }

    /// Open a database file directly.
    this(string path, CompanyContext context = null)
    {
        this.context = context;
        raw = Database(path);
        remembered = new Remembered;
        scope (failure) close();
        // Install the busy handler before WAL can contend with another opener/writer.
        raw.run("PRAGMA busy_timeout = 5000");
        // SQLite can return SQLITE_BUSY immediately when changing journal mode,
        // even with a busy handler. Bound retries to the same five-second budget.
        auto deadline = MonoTime.currTime + 5000.msecs;
        for (;;)
        {
            raw.run(format("PRAGMA busy_timeout = %d", max(1, (deadline - MonoTime.currTime).total!"msecs")));
            try
            {
                raw.run("PRAGMA journal_mode = WAL");
                break;
            }
            catch (SqliteException error)
            {
                auto remaining = deadline - MonoTime.currTime;
                if ((error.code & 255) != 5 || remaining <= Duration.zero) throw error;
                Thread.sleep(min(25.msecs, remaining));
            }
        }
        configure();
        dropPositionSlugConstraint();
        freeMessageAuthors();
        // Take the write lock before any schema inspection: a waiting opener must
        // observe the previous initializer's committed migrations, not stale columns.
        tx({ migrate(); });
        remembering = true;
    }

    /// Per-connection settings that are not stored in the database file.
    private void configure()
    {
        raw.run("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
        remembered.attach(raw.handle);
        raw.createFunction("finalisation_hash_v1", (string kind, string json) {
            if (metadataHash is null) throw new Exception("Metadata hashing is unavailable");
            return metadataHash(kind, json);
        });
    }

    private this(Database raw, CompanyContext context)
    {
        this.raw = raw;
        this.context = context;
        remembered = new Remembered;
    }

    /**
     * A private in-memory copy of this database as it stands, already migrated. Opening a new database
     * runs every migration; copying one is far cheaper, which is what lets each test start from a fresh one.
     */
    DB copyToMemory()
    {
        auto copy = new DB(Database(":memory:"), context);
        scope (failure) copy.close();
        copyPages(raw, copy.raw);
        copy.configure();
        copy.remembering = true;
        return copy;
    }

    /// Write a copy of a database file as it stands now, on a connection of its own: others go on using it meanwhile. May run on any thread.
    static void copyFile(string path, string to)
    {
        import d2sqlite3.sqlite3 : SQLITE_OPEN_READONLY;

        auto source = Database(path, SQLITE_OPEN_READONLY);
        scope (exit) source.close();
        source.run("PRAGMA busy_timeout = 5000");
        auto copy = Database(to);
        scope (exit) copy.close();
        copyPages(source, copy);
    }

    // Page by page, so that no function a schema uses has to be known.
    private static void copyPages(Database from, Database to)
    {
        import d2sqlite3.sqlite3 : sqlite3_backup_init, sqlite3_backup_step, sqlite3_backup_finish, sqlite3_errmsg, SQLITE_DONE, SQLITE_OK;
        import std.string : fromStringz;

        auto backup = sqlite3_backup_init(to.handle, "main", from.handle, "main");
        if (backup is null) throw new Exception("The database could not be copied: " ~ sqlite3_errmsg(to.handle).fromStringz.idup);
        const stepped = sqlite3_backup_step(backup, -1);
        const finished = sqlite3_backup_finish(backup);
        if (stepped != SQLITE_DONE || finished != SQLITE_OK) throw new Exception("The database could not be copied: " ~ sqlite3_errmsg(to.handle).fromStringz.idup);
    }

    void close()
    {
        // A statement must be let go before its database closes, and the collector would do it too late.
        foreach (ref p; prepared) p.statement.finalize();
        prepared = null;
        if (versionOf != Statement.init) versionOf.finalize();
        versionOf = Statement.init;
        remembered.detach();
        raw.close();
    }

    private void migrate()
    {
        // Codex threads were recorded before Claude sessions were: keep them, now marked as Codex.
        if (hasTable("codex_threads") && !hasTable("native_threads"))
            raw.run(`DROP INDEX IF EXISTS codex_threads_staff; DROP INDEX IF EXISTS codex_threads_pending;
                ALTER TABLE codex_threads RENAME TO native_threads;
                ALTER TABLE native_threads ADD COLUMN runtime TEXT NOT NULL DEFAULT 'codex' CHECK(runtime IN ('codex','claude'));`);
        raw.run(SCHEMA);
        raw.run(INDEXES);
        auto forgeOps = get("SELECT sql FROM sqlite_master WHERE name='forge_write_ops'")["sql"].get!string;
        // SQLite cannot widen a CHECK in place. Keep existing queued operations under the combined schema.
        if (!forgeOps.canFind("'pr_close'"))
        {
            raw.run("DROP INDEX forge_write_ops_pending; ALTER TABLE forge_write_ops RENAME TO forge_write_ops_legacy;");
            raw.run(FORGE_WRITE_SCHEMA);
            raw.run("INSERT INTO forge_write_ops SELECT * FROM forge_write_ops_legacy; DROP TABLE forge_write_ops_legacy;");
        }
        if (!get("SELECT sql FROM sqlite_master WHERE name='forge_artifact_ops'")["sql"].get!string.canFind("'head'"))
        {
            raw.run("DROP INDEX forge_artifact_ops_pending; ALTER TABLE forge_artifact_ops RENAME TO forge_artifact_ops_legacy;");
            raw.run(FORGE_ARTIFACT_SCHEMA);
            raw.run("INSERT INTO forge_artifact_ops SELECT * FROM forge_artifact_ops_legacy; DROP TABLE forge_artifact_ops_legacy;");
        }
        raw.run("CREATE INDEX IF NOT EXISTS forge_head_expiry ON forge_artifact_ops(json_extract(args,'$.expires')) WHERE op='head'");
        ensureColumn("forge_issue_comments", "self_authored", "INTEGER NOT NULL DEFAULT 0");
        ensureColumn("forge_issues", "repo_seen", "INTEGER NOT NULL DEFAULT 1");
        ensureColumn("forge_issue_comments", "repo_seen", "INTEGER NOT NULL DEFAULT 1");
        ensureColumn("forge_issue_comments", "ticket_link_id", "INTEGER");
        ensureColumn("forge_accounts", "github_login", "TEXT");
        ensureColumn("forge_accounts", "label", "TEXT");
        ensureColumn("forge_project_repositories", "access", "TEXT NOT NULL DEFAULT 'read_write' CHECK (access IN ('read_write','read_only'))");
        // Saved opt-ins made before Headcount enforced the gate need fresh manager confirmation.
        ensureColumn("forge_ci_projects", "enforced", "INTEGER NOT NULL DEFAULT 0 CHECK (enforced IN (0,1))");
        ensureColumn("context", "summary", "TEXT NOT NULL DEFAULT ''");
        if (get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='forge_connections'").found)
        {
            // The singleton recorded company approvals, but had no evidence of project ownership.
            raw.run(`INSERT INTO forge_accounts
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
        if (!hasColumn("subscriptions", "project_id"))
        {
            raw.run("ALTER TABLE subscriptions RENAME TO subscriptions_legacy");
            raw.run(SUBSCRIPTIONS_SCHEMA);
            raw.run(`INSERT INTO subscriptions (id, staff_id, target_type, target, created_at)
                SELECT id, staff_id, target_type, target, created_at FROM subscriptions_legacy;
                DROP TABLE subscriptions_legacy;`);
        }
        ensureColumn("subscriptions", "unassigned_only", "INTEGER NOT NULL DEFAULT 0 CHECK (unassigned_only=0 OR (unassigned_only=1 AND target_type='event_type' AND target='ticket.created'))");
        raw.run(`DROP INDEX IF EXISTS subscriptions_global;
            DROP INDEX IF EXISTS subscriptions_project;
            CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_global_filter
            ON subscriptions(target_type, target, staff_id, unassigned_only) WHERE project_id IS NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_project_filter
            ON subscriptions(target_type, target, project_id, staff_id, unassigned_only) WHERE project_id IS NOT NULL;`);
        // columns added after the first release
        ensureColumn("positions", "account_id", "INTEGER REFERENCES accounts(id)");
        ensureColumn("positions", "worker_models", "TEXT"); // optional suitable-model list
        ensureColumn("positions", "worker_model_pairs", "TEXT"); // exact account/model choices for worker pools
        ensureActivePositionSlugs();
        ensureColumn("positions", "network", "INTEGER"); // NULL inherits (on), 0 off, 1 on
        ensureColumn("positions", "project_id", "INTEGER REFERENCES projects(id)"); // the role's project; NULL = company-wide
        ensureColumn("positions", "codex_sandbox", "TEXT"); // NULL inherits the host default
        ensureColumn("positions", "cross_company_send", "INTEGER NOT NULL DEFAULT 0 CHECK (cross_company_send IN (0,1))");
        ensureColumn("peer_chats", "peer_server", "TEXT");
        ensureColumn("peer_chats", "peer_uid", "TEXT");
        ensureColumn("peer_chats", "legacy_closed", "INTEGER NOT NULL DEFAULT 0 CHECK (legacy_closed IN (0,1))");
        ensureColumn("peer_chat_outbox", "refused", "TEXT");
        ensureColumn("positions", "exhaustion_migration", "TEXT"); // NULL/off: wait on an exhausted account; 'swap' or 'handover' moves queued work
        ensureColumn("staff", "model", "TEXT");
        ensureColumn("staff", "effort", "TEXT");
        ensureColumn("staff", "network", "INTEGER"); // NULL takes the role's, 0 off, 1 on
        ensureColumn("staff", "codex_sandbox", "TEXT"); // NULL takes the role's
        // Future explicit names bypass legacy worker-name shortening. Prior intent is unknown.
        ensureColumn("staff", "name_custom", "INTEGER NOT NULL DEFAULT 0");
        ensureColumn("staff", "account_id", "INTEGER REFERENCES accounts(id)");
        ensureColumn("staff", "broadcast_wake", "INTEGER NOT NULL DEFAULT 0");
        ensureColumn("staff", "admin_retired_at", "TEXT"); // explicit retirement never revives automatically
        ensureColumn("staff", "deleted_at", "TEXT"); // the row is the worker's tombstone; its old handle is in reserved_handles
        ensureColumn("staff", "start_error", "TEXT"); // why the host last failed to start this agent; cleared by the next start
        ensureColumn("staff", "start_error_at", "TEXT");
        ensureColumn("sessions", "model", "TEXT");
        ensureColumn("sessions", "effort", "TEXT");
        ensureColumn("sessions", "account_id", "INTEGER REFERENCES accounts(id)");
        ensureColumn("accounts", "usage_json", "TEXT"); // last reading of identity, limits and models
        ensureColumn("accounts", "usage_at", "TEXT");
        ensureColumn("accounts", "default_model", "TEXT");
        ensureColumn("accounts", "disabled_at", "TEXT"); // kept as history, never selected while set
        ensureColumn("accounts", "disabled_reason", "TEXT");
        ensureColumn("accounts", "plan", "TEXT"); // Antigravity sign-ins: a preset plan id or 'custom'
        ensureColumn("accounts", "plan_usd_month", "REAL"); // custom plans only
        ensureColumn("accounts", "parent_account_id", "INTEGER REFERENCES accounts(id)");
        raw.run("CREATE UNIQUE INDEX IF NOT EXISTS accounts_companion_parent ON accounts(parent_account_id) WHERE parent_account_id IS NOT NULL");
        ensureColumn("requests", "working_on", "TEXT NOT NULL DEFAULT ''"); // what the asker is in the middle of
        ensureColumn("requests", "refs", "TEXT NOT NULL DEFAULT '[]'"); // tickets, conversations, articles the decider may need to open
        ensureColumn("requests", "why_yours", "TEXT NOT NULL DEFAULT ''"); // why the asker cannot settle it themselves
        ensureColumn("requests", "conversation_id", "INTEGER REFERENCES conversations(id)"); // the side-chat for questions before deciding
        ensureColumn("sessions", "runtime", "TEXT");
        run("UPDATE conversations SET kind='chat' WHERE kind IN ('dm','group','conference')");
        ensureColumn("sessions", "token", "TEXT"); // lets this session's out-of-process tool server prove who it is
        ensureColumn("tickets", "label", "TEXT"); // optional 1–2 word label shown beside people in the UI
        ensureColumn("sessions", "usage_mark", "TEXT"); // the runtime's last running totals (JSON), to take each turn's rise from
        ensureColumn("sessions", "prompt_convs", "TEXT NOT NULL DEFAULT '[]'"); // conversations whose notices are in the pending prompt
        ensureColumn("sessions", "pause_now", "INTEGER NOT NULL DEFAULT 0"); // a "Pause now" the host has yet to carry out
        ensureColumn("sessions", "interrupt_by", "INTEGER"); // who asked the host to stop the running turn; cleared when the turn ends
        ensureColumn("sessions", "active_prompt", "TEXT"); // JSON { text, convs } retained until the turn outcome commits
        ensureColumn("sessions", "private_broadcast", "INTEGER NOT NULL DEFAULT 0");
        ensureColumn("sessions", "first_prompt_state", "INTEGER NOT NULL DEFAULT 0"); // 0 unprepared, 1 prepared in flight/queued, 2 settled
        foreach (table; ["projects", "staff", "sessions"])
        {
            ensureColumn(table, "additional_workdirs", "TEXT NOT NULL DEFAULT '[]'");
            ensureColumn(table, "workdirs_version", "INTEGER NOT NULL DEFAULT 0");
        }
        ensureColumn("sessions", "role_workdir_ids", "TEXT NOT NULL DEFAULT '[]'");
        ensureColumn("projects", "merger_id", "INTEGER REFERENCES staff(id)"); // who merges its pull requests and is told of their sign-offs at once
        ensureColumn("projects", "startup_guidance", "TEXT NOT NULL DEFAULT ''");
        ensureColumn("startup_guidance", "review_criteria", "TEXT NOT NULL DEFAULT '[]'"); // ordered [{id,text}] every review must answer
        ensureColumn("projects", "review_criteria", "TEXT NOT NULL DEFAULT '[]'");
        ensureColumn("positions", "review_criteria", "TEXT NOT NULL DEFAULT '[]'");
        ensureColumn("review_rounds", "criteria_json", "TEXT"); // the criteria snapshot this round is judged against
        ensureColumn("projects", "rebase_behind_limit", "INTEGER"); // overrides the company limit; NULL inherits, 0 is off
        ensureColumn("forge_accounts", "access", "TEXT NOT NULL DEFAULT 'read_only' CHECK (access IN ('read_only','read_write'))");
        ensureColumn("managed_worktrees", "pushed_branch", "TEXT");
        ensureColumn("managed_worktrees", "pushed_head", "TEXT");
        ensureColumn("notices", "claimed_session", "INTEGER"); // delivery ownership, not the addressee
        ensureColumn("notices", "broadcast_pending", "INTEGER NOT NULL DEFAULT 0");
        // What a backend took in, apart from the host's own bookkeeping: the session whose prompt carries the text, and when it was taken.
        ensureColumn("notices", "carried_session", "INTEGER");
        ensureColumn("notices", "received_session", "INTEGER");
        ensureColumn("notices", "received_at", "TEXT");
        ensureColumn("notices", "received_ref", "TEXT"); // JSON: where the accepted text lands in the session's record
        raw.run("CREATE INDEX IF NOT EXISTS notices_carried ON notices(carried_session) WHERE carried_session IS NOT NULL AND received_at IS NULL");
        raw.run("CREATE INDEX IF NOT EXISTS notices_received ON notices(received_session) WHERE received_session IS NOT NULL");
        raw.run("CREATE INDEX IF NOT EXISTS notices_broadcast_pending ON notices(staff_id) WHERE broadcast_pending=1");
        ensureColumn("items", "reviewer_id", "INTEGER REFERENCES staff(id)"); // set on a ticket's review check: who reviews it
        // Whether someone reviews is asked before each of their turns.
        raw.run("CREATE INDEX IF NOT EXISTS items_reviewer ON items(reviewer_id) WHERE reviewer_id IS NOT NULL");
        ensureColumn("items", "landing_approval_id", "INTEGER REFERENCES events(id)");
        ensureColumn("landings", "approval_event_id", "INTEGER REFERENCES events(id)");
        ensureColumn("landings", "rebase_assertion_id", "INTEGER REFERENCES events(id)");
        ensureColumn("landings", "review_base_id", "TEXT");
        ensureColumn("landings", "sync_destination", "TEXT");
        ensureColumn("landings", "sync_state", "TEXT");
        ensureColumn("landings", "sync_detail", "TEXT");
        ensureColumn("requests", "kind", "TEXT NOT NULL DEFAULT 'decision'"); // decision | assistance
        ensureColumn("sessions", "switch_json", "TEXT"); // a model/account change or handover waiting to be applied (JSON)
        raw.run(`CREATE INDEX IF NOT EXISTS sessions_record_owner ON sessions(staff_id, id);
            CREATE INDEX IF NOT EXISTS sessions_record_handover ON sessions((` ~ RECORD_HANDOVER_RECIPIENT ~ `), id)
                WHERE (` ~ RECORD_HANDOVER_RECIPIENT ~ `) IS NOT NULL;
            CREATE INDEX IF NOT EXISTS staff_record_manager ON staff(manager_id);
            CREATE INDEX IF NOT EXISTS positions_reports_to ON positions(reports_to);`);
        ensureColumn("sessions", "import_source", "TEXT");
        ensureColumn("sessions", "import_fork", "TEXT");
        ensureColumn("sessions", "import_account_id", "INTEGER");
        ensureColumn("sessions", "import_provider", "TEXT");
        ensureColumn("sessions", "import_profile", "TEXT");
        ensureColumn("sessions", "import_pending", "INTEGER NOT NULL DEFAULT 0");
        ensureColumn("sessions", "import_ancestor", "INTEGER NOT NULL DEFAULT 0");
        ensureColumn("sessions", "launch_cwd", "TEXT");
        if (onOpen !is null) onOpen(this);
        raw.run(`DROP INDEX IF EXISTS session_import_source;
            CREATE UNIQUE INDEX IF NOT EXISTS session_import_reservation ON sessions(import_provider,import_source)
            WHERE import_source IS NOT NULL AND (import_pending=0 OR status<>'done');`);
        ensureColumn("sessions", "home_removed_at", "TEXT");
        // The native profile fingerprint the session's last turn ran its native session in: a revival reopens it only there.
        ensureColumn("sessions", "native_profile", "TEXT");
        // Clear legacy retention even on databases that already track home removal.
        run("UPDATE sessions SET keep_home=0 WHERE keep_home<>0 AND status IN ('done','failed')");
        ensureColumn("sessions", "workdirs_told", "TEXT");
        ensureColumn("sessions", "network_told", "TEXT"); // the network label last announced to the agent
        // A database made by an earlier cut of the usage tables lacks these; the archive indexes need them.
        foreach (t; ["usage_samples", "usage_resets"])
        {
            ensureColumn(t, "account_name", "TEXT NOT NULL DEFAULT ''");
            ensureColumn(t, "provider", "TEXT NOT NULL DEFAULT ''");
            run(format(`UPDATE %1$s SET account_name=COALESCE((SELECT name FROM accounts a WHERE a.id=%1$s.account_id), account_name),
                provider=COALESCE((SELECT provider FROM accounts a WHERE a.id=%1$s.account_id), provider) WHERE account_name='' OR provider=''`, t));
        }
        ensureColumn("usage_resets", "awaiting_schedule", "INTEGER NOT NULL DEFAULT 0");
        // Per-turn cache telemetry. NULL = not reported.
        ensureColumn("ledger", "started_at", "TEXT"); // when the host claimed the turn (`at` is when it finished)
        ensureColumn("ledger", "idle_gap_s", "INTEGER"); // started_at minus the session's previous ledger `at`
        ensureColumn("ledger", "wake", "TEXT"); // JSON array of wake-cause tags
        ensureColumn("ledger", "cache_write_5m", "INTEGER"); // Claude main loop only; NULL for Codex
        ensureColumn("ledger", "cache_write_1h", "INTEGER");
        ensureColumn("ledger", "first_cache_read", "INTEGER"); // the turn's first main-thread model call
        ensureColumn("ledger", "first_cache_write", "INTEGER");
        ensureColumn("ledger", "context_tokens", "INTEGER"); // the last main-thread call's whole prompt + output
        ensureColumn("ledger", "last_call_at", "TEXT"); // when the last main-thread model response arrived
        ensureColumn("sessions", "prompt_wake", "TEXT NOT NULL DEFAULT '[]'"); // wake causes of the pending prompt
        ensureColumn("company", "uid", "TEXT"); // what the company is known by for good; made when first asked for
        // Early usage tables required account_id. Archive detachment needs NULL; SQLite cannot relax a column in place.
        foreach (table; ["usage_samples", "usage_resets"])
        {
            if (!all(format("PRAGMA table_info(%s)", table)).any!(c => c["name"] == "account_id" && c["notnull"].get!long != 0)) continue;
            auto original = get("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", table)["sql"].get!string;
            auto replacement = original
                .replaceFirst(regex(`CREATE TABLE (?:IF NOT EXISTS )?` ~ table, "i"), "CREATE TABLE " ~ table ~ "_nullable")
                .replaceFirst(regex(`account_id\s+INTEGER\s+NOT\s+NULL`, "i"), "account_id INTEGER");
            raw.run(replacement);
            raw.run(format("INSERT INTO %1$s_nullable SELECT * FROM %1$s; DROP TABLE %1$s; ALTER TABLE %1$s_nullable RENAME TO %1$s;", table));
        }
        // A legacy-table rebuild drops its indexes. Create these only after columns and constraints have migrated.
        raw.run(`CREATE INDEX IF NOT EXISTS usage_samples_window ON usage_samples(account_id,window_key,id);
            CREATE INDEX IF NOT EXISTS usage_samples_time ON usage_samples(sampled_at);
            CREATE INDEX IF NOT EXISTS usage_resets_window ON usage_resets(account_id,window_key,id);
            CREATE INDEX IF NOT EXISTS usage_samples_archive ON usage_samples(account_id,account_name,provider,window_key,id);
            CREATE INDEX IF NOT EXISTS usage_resets_archive ON usage_resets(account_id,account_name,provider,window_key,id);`);
        // Preserve every recoverable identity, including deleted accounts whose history survives.
        // Reopening may raise the mark (e.g. after an import), but must never lower it.
        long high = get(`SELECT COALESCE(MAX(id),0) id FROM (
            SELECT MAX(id) id FROM accounts UNION ALL SELECT MAX(account_id) FROM positions
            UNION ALL SELECT MAX(account_id) FROM staff UNION ALL SELECT MAX(account_id) FROM sessions
            UNION ALL SELECT MAX(account_id) FROM ledger UNION ALL SELECT MAX(account_id) FROM usage_samples
            UNION ALL SELECT MAX(account_id) FROM usage_resets
            UNION ALL SELECT MAX(entity_id) FROM events WHERE entity_type='account'
            UNION ALL SELECT MAX(entity_id) FROM taggings WHERE entity_type='account'
            UNION ALL SELECT MAX(from_id) FROM links WHERE from_type='account'
            UNION ALL SELECT MAX(to_id) FROM links WHERE to_type='account'
          )`)["id"].get!long;
        foreach (row; all("SELECT switch_json FROM sessions WHERE switch_json IS NOT NULL"))
        {
            Json state;
            try state = parseJsonString(row["switch_json"].get!string);
            catch (Exception) continue; // corrupt JSON has no trustworthy identity
            if (state.type != Json.Type.object) continue;
            foreach (key; ["pending", "handover"])
            {
                auto holder = state[key];
                if (holder.type != Json.Type.object) continue;
                auto id = holder["account_id"];
                if (id.type == Json.Type.int_ && isSafeInteger(id.get!long) && id.get!long > high) high = id.get!long;
            }
        }
        run(`INSERT INTO account_id_sequence (singleton,last_id) VALUES (1,?)
            ON CONFLICT(singleton) DO UPDATE SET last_id=MAX(last_id,excluded.last_id)`, high);
    }

    /// Called inside the opening transaction once the session columns exist. Record recovery hooks in here.
    static void function(DB) onOpen;

    /// Allocate and insert together under the SQLite write lock; failed inserts roll back the mark too.
    long insertAccount(string name, string provider, string kind, string value, string note, string createdAt,
        Nullable!string defaultModel = Nullable!string.init)
    {
        return tx({
            auto id = get("SELECT last_id FROM account_id_sequence WHERE singleton=1")["last_id"].get!long + 1;
            if (!isSafeInteger(id)) throw new Exception("Account ID space exhausted");
            run("UPDATE account_id_sequence SET last_id=? WHERE singleton=1", id);
            run("INSERT INTO accounts (id,name,provider,kind,value,note,created_at,default_model) VALUES (?,?,?,?,?,?,?,?)",
                id, name, provider, kind, value, note, createdAt, defaultModel);
            return id;
        });
    }

    private bool legacyPositionSlug()
    {
        return all("PRAGMA index_list(positions)").any!(index => index["origin"] == "u"
            && all(format(`PRAGMA index_info("%s")`, index["name"].get!string)).map!(c => c["name"].get!string).join(",") == "slug");
    }

    /**
     * Older databases declared positions.slug UNIQUE, which kept a deleted role's slug forever. SQLite cannot drop a column
     * constraint, so rebuild the table with the same columns, rows and IDs. Seats, sessions and other rows refer to roles by
     * ID and stay attached. Foreign keys must be off to drop a referenced table, and that can only change outside a transaction.
     */
    private void dropPositionSlugConstraint()
    {
        if (!legacyPositionSlug()) return;
        raw.run("PRAGMA foreign_keys = OFF");
        scope (exit) raw.run("PRAGMA foreign_keys = ON");
        tx({
            if (!legacyPositionSlug()) return; // another opener migrated it while this one waited for the lock
            auto original = get("SELECT sql FROM sqlite_master WHERE type='table' AND name='positions'")["sql"].get!string;
            auto header = regex(`^CREATE TABLE (?:IF NOT EXISTS )?"?positions"?\s*\(`, "i");
            auto unique = regex(`\bslug\s+TEXT\s+UNIQUE\b`, "i");
            if (original.matchFirst(header).empty || original.matchFirst(unique).empty)
                throw new Exception("Unrecognised positions table; cannot free the slugs of deleted roles.");
            raw.run(original.replaceFirst(header, "CREATE TABLE positions_rebuild (").replaceFirst(unique, "slug TEXT"));
            raw.run(`INSERT INTO positions_rebuild SELECT * FROM positions;
                DROP TABLE positions;
                ALTER TABLE positions_rebuild RENAME TO positions;`);
            ensureActivePositionSlugs();
            bool[string] tables;
            size_t broken;
            foreach (row; all("PRAGMA foreign_key_check"))
                if (row["parent"] == "positions" || row["table"] == "positions")
                {
                    broken++;
                    tables[row["table"].get!string] = true;
                }
            if (broken)
                throw new Exception(format("Rebuilding positions would break %d reference(s) from %s.", broken, tables.keys.join(", ")));
        });
    }

    private bool legacyMessageAuthors()
    {
        return all("PRAGMA table_info(messages)").any!(c => c["name"] == "author_id" && c["notnull"].get!long != 0);
    }

    /**
     * Older databases required every message to have a local author. A message from another company has none, and
     * SQLite cannot relax a column in place, so rebuild the table. Message IDs stay as they are: attachments, read
     * marks and the text index refer to them. The schema that follows restores the indexes.
     */
    private void freeMessageAuthors()
    {
        if (!legacyMessageAuthors()) return;
        raw.run("PRAGMA foreign_keys = OFF");
        scope (exit) raw.run("PRAGMA foreign_keys = ON");
        tx({
            if (!legacyMessageAuthors()) return; // another opener migrated it while this one waited for the lock
            raw.run(MESSAGES_SCHEMA.replace("IF NOT EXISTS messages", "messages_rebuild"));
            raw.run(`INSERT INTO messages_rebuild (id,conversation_id,author_id,body,created_at)
                SELECT id,conversation_id,author_id,body,created_at FROM messages;
                DROP TABLE messages;
                ALTER TABLE messages_rebuild RENAME TO messages;`);
            if (all("PRAGMA foreign_key_check").any!(row => row["parent"] == "messages" || row["table"] == "messages"))
                throw new Exception("Rebuilding messages would break existing references.");
        });
    }

    private void ensureActivePositionSlugs()
    {
        ensureColumn("positions", "deleted_at", "TEXT");
        raw.run("CREATE UNIQUE INDEX IF NOT EXISTS positions_active_slug ON positions(slug) WHERE deleted_at IS NULL");
    }

    private bool hasTable(string name)
    {
        return get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name).found;
    }

    private bool hasColumn(string table, string column)
    {
        return all(format("PRAGMA table_info(%s)", table)).any!(c => c["name"] == column);
    }

    private void ensureColumn(string table, string column, string decl)
    {
        if (!hasColumn(table, column)) raw.run(format("ALTER TABLE %s ADD COLUMN %s %s", table, column, decl));
    }

    private static struct Prepared
    {
        Statement statement;
        Touches touches;
    }

    /**
     * Statements already compiled, by their text. The same few hundred statements make up nearly all
     * the work, and compiling one costs more than running most of them.
     *
     * Each helper below reads all it needs and resets its statement before returning, so a statement
     * is never taken from here while still in use, and none holds a read open between calls.
     */
    private Prepared[string] prepared;
    private enum MAX_PREPARED = 1000; // text built per call (an IN list of IDs) would otherwise grow this without end

    /// What reads found, kept until a table they read is written. While the schema is still being made nothing is.
    Remembered remembered;
    private bool remembering;
    private Statement versionOf; // asks how often other connections wrote
    private long lastVersion;

    // Make a statement ready for its next use. SQLite reports a failed statement's error again here; it has been thrown once already.
    private static void release(ref Statement statement) nothrow
    {
        try statement.reset();
        catch (Exception)
        {
        }
    }

    private Prepared prepare(string sql)
    {
        if (auto known = sql in prepared) return *known;
        Prepared made;
        made.touches = remembered.gather({ made.statement = raw.prepare(sql); });
        if (prepared.length < MAX_PREPARED) prepared[sql] = made;
        return made;
    }

    private static void bind(ref Statement statement, P[] p)
    {
        statement.clearBindings();
        foreach (i, param; p)
        {
            auto index = cast(int) i + 1;
            param.value.match!(
                (typeof(null) _) => statement.bind(index, null),
                (long v) => statement.bind(index, v),
                (double v) => statement.bind(index, v),
                (string v) => statement.bind(index, v));
        }
    }

    // Let go of what was read before another connection wrote.
    private void noticeOthers()
    {
        if (versionOf == Statement.init) versionOf = raw.prepare("PRAGMA data_version");
        auto results = versionOf.execute();
        const version_ = results.front.peek!long(0);
        release(versionOf);
        if (version_ != lastVersion) remembered.forget();
        lastVersion = version_;
    }

    // Before every answer from memory: whoever committed, on whatever thread or in another process, a read begun after sees it.
    // Within a transaction nobody else can have written.
    private void catchUp()
    {
        if (depth == 0) noticeOthers();
    }

    /**
     * Something worked out from reads, named with what it was worked out for. The work is done again only once a
     * table those reads read was written. It must come from the reads alone: not from the time, a file, a setting that changes
     * or anything kept in memory.
     */
    T derive(T, Args...)(string what, scope T delegate() work, Args args) if (!hasAliasing!T)
    {
        return derived!T(what, work, params(args));
    }

    /// The same, for a list: each caller gets its own.
    T[] derive(T, Args...)(string what, scope T[] delegate() work, Args args) if (!hasAliasing!T)
    {
        return derived!(T[])(what, work, params(args)).dup;
    }

    private T derived(T)(string what, scope T delegate() work, P[] p)
    {
        const key = remembering ? keyOf!T(p, false) : null;
        if (!key.length) return work();
        catchUp();
        return remembered.derive!T(what ~ key, work);
    }

    /*
     * The rows of a read, or only the first. They may be kept to answer the same read again, so a caller
     * hands on a copy.
     */
    private T[] read(T)(string sql, P[] p, bool first)
    {
        auto of = prepare(sql);
        remembered.looked(of.touches);
        T[] rows;
        string key;
        static if (is(T == Json) || !hasAliasing!T)
            if (remembering && Remembered.serves(of.touches)) key = keyOf!T(p, first);
        if (key.length)
        {
            catchUp();
            if (remembered.find(of.touches, key, rows)) return rows;
        }
        auto timing = timed(sql);
        bind(of.statement, p);
        scope (exit) release(of.statement);
        // A write that returns rows.
        scope (exit) if (of.touches.writes.length) remembered.wrote(of.touches);
        static if (is(T == Json)) string[] columns;
        else int[string] columns;
        foreach (row; of.statement.execute())
        {
            static if (is(T == Json))
            {
                if (columns is null) columns = columnNames(row);
                rows ~= rowJson(row, columns);
            }
            else
            {
                if (columns is null) columns = columnIndex(row);
                rows ~= rowStruct!T(row, columns);
            }
            if (first) break;
        }
        if (key.length) remembered.keep(of.touches, key, rows);
        return rows;
    }

    /// Execute a write.
    RunResult run(Args...)(string sql, Args args)
    {
        auto timing = timed(sql);
        auto of = prepare(sql);
        bind(of.statement, params(args));
        scope (exit) release(of.statement);
        scope (failure) remembered.wrote(of.touches);
        of.statement.execute();
        // One that found nothing to change leaves what was read standing.
        if (of.touches.writes.length && raw.changes) remembered.wrote(of.touches);
        return RunResult(raw.changes, raw.lastInsertRowid);
    }

    /// Execute an insert and return the new row ID.
    long insert(Args...)(string sql, Args args)
    {
        return run(sql, args).lastInsertRowid;
    }

    /// The first row as an object keyed by column name, or `Json.undefined` when there is none.
    Json get(Args...)(string sql, Args args)
    {
        auto rows = read!Json(sql, params(args), true);
        return rows.length ? rows[0].clone : Json.undefined;
    }

    /// Every row as an object keyed by column name.
    Json[] all(Args...)(string sql, Args args)
    {
        return read!Json(sql, params(args), false).map!(row => row.clone).array;
    }

    /// The first row mapped onto a struct by column name, or null when there is none.
    Nullable!T one(T, Args...)(string sql, Args args) if (is(T == struct))
    {
        auto rows = read!T(sql, params(args), true);
        return rows.length ? Nullable!T(rows[0]) : Nullable!T.init;
    }

    /// Every row mapped onto a struct by column name.
    T[] list(T, Args...)(string sql, Args args) if (is(T == struct))
    {
        return read!T(sql, params(args), false).dup;
    }

    /// Whether a transaction is open on this connection.
    bool inTransaction() const => depth > 0;

    /// Run fn in a transaction; nested calls join the outer one.
    T tx(T)(scope T delegate() fn)
    {
        if (depth > 0) return fn();
        raw.run("BEGIN IMMEDIATE");
        depth++;
        scope (exit) depth--;
        scope (failure)
        {
            // What was read since holds what is now undone.
            remembered.forget();
            raw.run("ROLLBACK");
        }
        if (remembering) noticeOthers();
        static if (is(T == void))
        {
            fn();
            raw.run("COMMIT");
        }
        else
        {
            auto r = fn();
            raw.run("COMMIT");
            return r;
        }
    }
}

// Names a read among those of one statement: what is asked for and with which parameters. Empty for one not to be kept.
private string keyOf(T)(const P[] p, bool first)
{
    enum LONGEST = 256; // a text this long is not asked for twice
    char[] key;
    key ~= first ? '1' : '*';
    static if (!is(T == Json)) key ~= T.mangleof;
    void raw(X)(X v) { key ~= (cast(const(char)*)&v)[0 .. X.sizeof]; }
    foreach (ref param; p)
    {
        bool long_;
        param.value.match!(
            (const typeof(null) _) { key ~= 'n'; },
            (const long v) { key ~= 'i'; raw(v); },
            (const double v) { key ~= 'd'; raw(v); },
            (const string v) { if (v.length > LONGEST) long_ = true; else { key ~= 's'; raw(v.length); key ~= v; } });
        if (long_) return null;
    }
    return (() @trusted => cast(string) key)();
}

private string[] columnNames(Row row)
{
    auto names = new string[row.length];
    foreach (i; 0 .. row.length) names[i] = row.columnName(i);
    return names;
}

private Json rowJson(Row row, string[] names)
{
    auto object = Json.emptyObject;
    foreach (i; 0 .. row.length)
    {
        Json value;
        final switch (row.columnType(i))
        {
        case SqliteType.NULL: value = Json(null); break;
        case SqliteType.INTEGER: value = Json(row.peek!long(i)); break;
        case SqliteType.FLOAT: value = Json(row.peek!double(i)); break;
        case SqliteType.TEXT: value = Json(row.peek!string(i)); break;
        case SqliteType.BLOB:
            import std.base64 : Base64;

            value = Json(Base64.encode(row.peek!(ubyte[])(i)).idup);
            break;
        }
        object[names[i]] = value;
    }
    return object;
}

private int[string] columnIndex(Row row)
{
    int[string] columns;
    foreach (i; 0 .. row.length) columns[row.columnName(i)] = cast(int) i;
    return columns;
}

/**
 * Fill a struct from a row. Each field takes the column of the same name; columns without a field are
 * ignored and fields without a column keep their initial value. NULL needs a `Nullable` field, except
 * that a plain string field reads NULL as null.
 */
private T rowStruct(T)(Row row, int[string] columns)
{
    import std.traits : FieldNameTuple, TemplateArgsOf, isInstanceOf;

    T result;
    static foreach (name; FieldNameTuple!T)
    {{
        // A trailing underscore lets a field use a D keyword as its column name.
        enum column = name[$ - 1] == '_' ? name[0 .. $ - 1] : name;
        alias F = typeof(__traits(getMember, T, name));
        static if (!isComposed!F)
        if (auto index = column in columns)
        {
            const isNull = row.columnType(*index) == SqliteType.NULL;
            static if (isInstanceOf!(Nullable, F))
            {
                if (!isNull) __traits(getMember, result, name) = F(columnAs!(TemplateArgsOf!F[0])(row, *index));
            }
            else static if (is(F == bool)) __traits(getMember, result, name) = !isNull && row.peek!long(*index) != 0;
            else
            {
                if (!isNull) __traits(getMember, result, name) = columnAs!F(row, *index);
            }
        }
    }}
    return result;
}

// A field that is itself a record, or a table of them, is filled in by the caller: no column holds it.
private template isComposed(F)
{
    static if (is(F : Nullable!N, N)) enum isComposed = isComposed!N;
    else enum isComposed = (is(F == struct) && !isId!F) || is(F : V[K], V, K);
}

// One column as a field's type. An enum field holds one of the texts a column may take.
private V columnAs(V)(Row row, int index)
{
    static if (is(V == enum)) return enumOf!V(row.peek!string(index));
    else static if (isId!V) return V(row.peek!long(index));
    else return row.peek!V(index);
}

/// The member of a text-valued enum that stands for this text. Throws when none does.
E enumOf(E)(string text) if (is(E == enum))
{
    import std.traits : EnumMembers;

    foreach (member; EnumMembers!E)
        if (cast(string) member == text) return member;
    throw new Exception(`"` ~ text ~ `" is not a ` ~ E.stringof);
}

/// Whether a value survives a round trip through a JSON number.
bool isSafeInteger(long v)
{
    return v >= -9_007_199_254_740_991 && v <= 9_007_199_254_740_991;
}

/// Turn free text into a safe FTS5 query (any-word match, ranked).
string ftsQuery(string text)
{
    import std.uni : toLower;

    string[] words;
    bool[string] seen;
    foreach (m; text.toLower.matchAll(regex(`[\p{L}\p{N}_]+`)))
    {
        if (m.hit in seen) continue;
        seen[m.hit] = true;
        words ~= `"` ~ m.hit ~ `"`;
    }
    return words.join(" OR ");
}

version (unittest)
{
    /// A fresh in-memory database, copied from one migrated template per thread.
    DB testDb()
    {
        static DB migrated;
        if (migrated is null) migrated = new DB(":memory:");
        return migrated.copyToMemory();
    }

    /// A fresh database file in a private temp directory, removed with its directory by the caller.
    string tempDbPath(string tag)
    {
        import std.file : tempDir, mkdirRecurse;
        import std.path : buildPath;
        import std.uuid : randomUUID;

        auto dir = buildPath(tempDir(), "headcount-test-" ~ tag ~ "-" ~ randomUUID().toString()[0 .. 8]);
        mkdirRecurse(dir);
        return buildPath(dir, "harness.db");
    }
}

unittest
{
    assert(now().matchFirst(regex(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$`)));
    auto instant = parseTime("2026-12-19T17:36:31.221Z").get;
    assert(instant.timestamp == "2026-12-19T17:36:31.221Z" && parseTime("2026-12-19T18:36:31+01:00").get.timestamp == "2026-12-19T17:36:31.000Z");
    assert(parseTime("1970-01-02").get.toUnixTime!long == 86_400 && parseTime("").isNull && parseTime("not a time at all").isNull);
    assert(parseTime(now()).get <= Clock.currTime(UTC()));
    assert(ftsQuery("Hello, hello WORLD_1 — żółć!") == `"hello" OR "world_1" OR "żółć"`);
    assert(ftsQuery("  ...  ") == "");
}

// A fresh database gets the whole schema, and reopening it is a no-op.
unittest
{
    auto db = testDb();
    assert(db.get("PRAGMA foreign_keys")["foreign_keys"] == 1);
    auto tables = db.all("SELECT name FROM sqlite_master WHERE type='table'").map!(r => r["name"].get!string).array;
    foreach (name; ["company", "positions", "staff", "sessions", "tickets", "messages", "messages_fts", "events",
            "subscriptions", "forge_write_ops", "account_id_sequence"])
        assert(tables.canFind(name), name);
    assert(db.get("SELECT last_id FROM account_id_sequence")["last_id"] == 0);
    assert(db.get("SELECT sql FROM sqlite_master WHERE name='positions'")["sql"].get!string.canFind("deleted_at"));
    db.close();

    import std.file : rmdirRecurse;
    import std.path : dirName;

    auto path = tempDbPath("reopen");
    scope (exit) rmdirRecurse(dirName(path));
    auto first = new DB(path);
    assert(first.get("PRAGMA journal_mode")["journal_mode"] == "wal");
    auto before = first.all("SELECT name, sql FROM sqlite_master ORDER BY name");
    first.close();
    auto second = new DB(path);
    assert(second.all("SELECT name, sql FROM sqlite_master ORDER BY name") == before);
    second.close();
}

// Parameters, row shapes and transactions.
unittest
{
    auto db = testDb();
    scope (exit) db.close();
    auto id = db.insert("INSERT INTO staff (handle,name,kind,created_at) VALUES (?,?,?,?)", "@a", "A", "human", now());
    assert(id == 1);
    auto row = db.get("SELECT id, handle, persona, 1.5 AS f FROM staff WHERE id=?", id);
    assert(row["id"] == 1 && row["handle"] == "@a" && row["persona"].type == Json.Type.null_ && row["f"] == 1.5);
    assert(!db.get("SELECT 1 FROM staff WHERE id=?", 99).found);
    assert(db.all("SELECT id FROM staff WHERE handle IN (?,?)", [P("@a"), P("@b")]).length == 1);
    assert(db.run("UPDATE staff SET persona=? WHERE id=?", null, id).changes == 1);
    // A null string slice is still text, never NULL.
    string empty;
    db.run("UPDATE staff SET persona=? WHERE id=?", empty, id);
    assert(db.get("SELECT persona FROM staff WHERE id=?", id)["persona"] == "");
    db.run("UPDATE staff SET persona=? WHERE id=?", Nullable!string.init, id);


    // Rows map onto structs by column name.
    static struct Person
    {
        long id;
        string handle;
        Nullable!string persona;
        Nullable!long manager_id;
        bool name_custom;
        string absent = "kept";
    }

    auto person = db.one!Person("SELECT * FROM staff WHERE id=?", id).get;
    assert(person.id == 1 && person.handle == "@a" && person.persona.isNull && person.manager_id.isNull
        && !person.name_custom && person.absent == "kept");
    assert(db.one!Person("SELECT * FROM staff WHERE id=?", 99).isNull);
    db.run("UPDATE staff SET persona='p', manager_id=1, name_custom=1 WHERE id=?", id);
    auto people = db.list!Person("SELECT * FROM staff");
    assert(people.length == 1 && people[0].persona.get == "p" && people[0].manager_id.get == 1 && people[0].name_custom);

    // A failed transaction rolls back, including work done by nested calls.
    try
        db.tx({
            db.tx({ db.run("UPDATE staff SET name='B' WHERE id=?", id); });
            throw new Exception("boom");
        });
    catch (Exception e) assert(e.msg == "boom");
    assert(db.get("SELECT name FROM staff WHERE id=?", id)["name"] == "A");
    assert(db.tx({ return db.get("SELECT count(*) n FROM staff")["n"].get!long; }) == 1);

    // Foreign keys are enforced.
    try
    {
        db.run("INSERT INTO seats (staff_id,position_id,since) VALUES (?,?,?)", 99, 99, now());
        assert(false);
    }
    catch (SqliteException) {}
}

// A copy is independent of its source and keeps the connection settings.
unittest
{
    auto source = testDb();
    scope (exit) source.close();
    source.insert("INSERT INTO staff (handle,name,kind,created_at) VALUES ('a','A','human','t')");
    auto copy = source.copyToMemory();
    scope (exit) copy.close();
    copy.run("UPDATE staff SET name='B'");
    assert(source.get("SELECT name FROM staff")["name"] == "A" && copy.get("SELECT name FROM staff")["name"] == "B");
    assert(copy.get("PRAGMA foreign_keys")["foreign_keys"] == 1);
    assert(copy.insertAccount("one", "claude", "default", "", "", now()) == 1);
}

// Account IDs are never reused, even after the account row is deleted.
unittest
{
    auto db = testDb();
    scope (exit) db.close();
    assert(db.insertAccount("one", "claude", "default", "", "", now()) == 1);
    assert(db.insertAccount("two", "claude", "default", "", "", now(), Nullable!string("model-x")) == 2);
    db.run("DELETE FROM accounts WHERE id=2");
    assert(db.insertAccount("three", "claude", "default", "", "", now()) == 3);
    // A duplicate name fails and rolls the mark back with it.
    try
    {
        db.insertAccount("three", "claude", "default", "", "", now());
        assert(false);
    }
    catch (SqliteException) {}
    assert(db.get("SELECT last_id FROM account_id_sequence")["last_id"] == 3);
}

// Legacy shapes migrate on open: unique position slugs, old subscriptions, required usage account IDs,
// a narrow forge operation CHECK, and an account high-water mark hidden in switch state.
unittest
{
    import std.file : rmdirRecurse;
    import std.path : dirName;

    auto path = tempDbPath("legacy");
    scope (exit) rmdirRecurse(dirName(path));
    {
        auto raw = Database(path);
        raw.run(`CREATE TABLE positions (id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL,
              description TEXT NOT NULL DEFAULT '', role_prompt TEXT NOT NULL DEFAULT '', reports_to INTEGER REFERENCES positions(id),
              kind TEXT NOT NULL DEFAULT 'standing', model TEXT, can_manage INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
            INSERT INTO positions (id,slug,title,created_at) VALUES (7,'coder','Coder','t');
            CREATE TABLE staff (id INTEGER PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
              manager_id INTEGER REFERENCES staff(id), status TEXT NOT NULL DEFAULT 'active', persona TEXT, created_at TEXT NOT NULL);
            INSERT INTO staff (id,handle,name,kind,created_at) VALUES (1,'@a','A','human','t');
            CREATE TABLE seats (id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id),
              position_id INTEGER NOT NULL REFERENCES positions(id), since TEXT NOT NULL, until TEXT, note TEXT);
            INSERT INTO seats (staff_id,position_id,since) VALUES (1,7,'t');
            CREATE TABLE subscriptions (id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id),
              target_type TEXT NOT NULL, target TEXT NOT NULL, created_at TEXT NOT NULL);
            INSERT INTO subscriptions VALUES (3,1,'ticket','T-1','t');
            CREATE TABLE usage_samples (id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL, window_key TEXT NOT NULL,
              used_pct REAL, resets_at TEXT, sampled_at TEXT NOT NULL);
            INSERT INTO usage_samples VALUES (1,41,'5h',10.5,NULL,'t');
            CREATE TABLE forge_write_ops (
              id INTEGER PRIMARY KEY, op TEXT NOT NULL CHECK (op IN ('push','pr_create')),
              staff_id INTEGER NOT NULL REFERENCES staff(id), session_id INTEGER, project_id INTEGER NOT NULL,
              ticket_id INTEGER, account_id INTEGER NOT NULL, repo_id TEXT NOT NULL, worktree_id INTEGER,
              pr_number INTEGER, args TEXT NOT NULL DEFAULT '{}',
              state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','failed')),
              result TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT);
            CREATE INDEX forge_write_ops_pending ON forge_write_ops(op, id) WHERE state='pending';`);
        raw.close();
    }
    auto db = new DB(path);
    scope (exit) db.close();

    // The slug is free again once the role is deleted, and the seat still points at the same role.
    assert(!db.legacyPositionSlug());
    db.run("UPDATE positions SET deleted_at='t' WHERE id=7");
    db.run("INSERT INTO positions (slug,title,created_at) VALUES ('coder','Coder 2','t')");
    assert(db.get("SELECT position_id FROM seats")["position_id"] == 7);
    assert(db.all("PRAGMA foreign_key_check").length == 0);

    auto sub = db.get("SELECT * FROM subscriptions");
    assert(sub["id"] == 3 && sub["project_id"].type == Json.Type.null_ && sub["unassigned_only"] == 0);

    assert(db.all("PRAGMA table_info(usage_samples)").any!(c => c["name"] == "account_id" && c["notnull"] == 0));
    assert(db.get("SELECT account_id, used_pct FROM usage_samples")["used_pct"] == 10.5);
    assert(db.get("SELECT sql FROM sqlite_master WHERE name='forge_write_ops'")["sql"].get!string.canFind("'pr_close'"));
    // A ticket's events are found through an index, not by reading every event.
    assert(db.all("EXPLAIN QUERY PLAN SELECT id FROM events WHERE entity_type='ticket' AND entity_id=1 AND type='ticket.landed'")[0]["detail"].get!string.canFind("events_entity"));

    // The usage sample's account 41 is the highest identity on record.
    assert(db.get("SELECT last_id FROM account_id_sequence")["last_id"] == 41);
    db.run("INSERT INTO sessions (staff_id,status,created_at,updated_at,switch_json) VALUES (1,'idle','t','t',?)",
        `{"pending":{"account_id":90},"handover":{"account_id":"x"}}`);
    db.run("INSERT INTO sessions (staff_id,status,created_at,updated_at,switch_json) VALUES (1,'idle','t','t','{broken')");
    db.close();
    db = new DB(path);
    assert(db.get("SELECT last_id FROM account_id_sequence")["last_id"] == 90);
}

// Two connections opening one new file at once both succeed and see the full schema.
unittest
{
    import core.thread : Thread;
    import std.file : rmdirRecurse;
    import std.path : dirName;

    auto path = tempDbPath("race");
    scope (exit) rmdirRecurse(dirName(path));
    shared string[] errors;
    Thread[] threads;
    foreach (i; 0 .. 4)
        threads ~= new Thread({
            try
            {
                auto db = new DB(path);
                assert(db.hasColumn("sessions", "launch_cwd"));
                db.close();
            }
            catch (Throwable e) synchronized errors ~= e.msg;
        }).start();
    foreach (t; threads) t.join();
    assert(errors.length == 0, (cast(string[]) errors).join("; "));
}

// A read is answered from memory until something it read is written: by this connection in any way, by a trigger or a
// foreign key, or by another connection.
unittest
{
    import std.exception : assertThrown;
    import std.file : rmdirRecurse;
    import std.path : dirName;

    static struct Item
    {
        long id;
        string name;
    }

    auto path = tempDbPath("remembered");
    scope (exit) rmdirRecurse(dirName(path));
    auto db = new DB(path);
    scope (exit) db.close();
    db.run("CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)");
    db.run("CREATE TABLE part (id INTEGER PRIMARY KEY, item_id INTEGER REFERENCES item(id) ON DELETE CASCADE)");
    db.run("CREATE TABLE seen (n INTEGER)");
    db.run("CREATE TRIGGER item_seen AFTER INSERT ON item BEGIN INSERT INTO seen VALUES (NEW.id); END");
    db.run("INSERT INTO item (name) VALUES (?)", "a");
    db.run("INSERT INTO part (item_id) VALUES (1)");

    // What reading does, and whether the database was asked.
    bool asked(T)(lazy T read, T expected)
    {
        const before = db.work.statements;
        auto got = read;
        assert(got == expected);
        return db.work.statements != before;
    }

    Item[] items() => db.list!Item("SELECT * FROM item ORDER BY id");
    long parts() => db.get("SELECT COUNT(*) n FROM part")["n"].get!long;
    long triggered() => db.get("SELECT COUNT(*) n FROM seen")["n"].get!long;
    const a = Item(1, "a"), b = Item(2, "b");
    assert(asked(items, [a]) && !asked(items, [a]) && asked(parts, 1L) && asked(triggered, 1L));
    // What a caller does to its rows stays with it, and other parameters are another read.
    auto mine = items;
    mine[0].name = "z";
    auto row = db.get("SELECT * FROM item WHERE id=?", 1);
    row["name"] = "z";
    assert(!asked(items, [a]) && !asked(db.get("SELECT * FROM item WHERE id=?", 1)["name"].get!string, "a") && !db.get("SELECT * FROM item WHERE id=?", 2).found);
    assert(asked(db.one!Item("SELECT * FROM item WHERE id=?", 1).get, a) && !asked(db.one!Item("SELECT * FROM item WHERE id=?", 1).get, a));

    // A write to one table leaves what was read of the others, unless a trigger or a foreign key reaches them.
    db.run("INSERT INTO item (name) VALUES (?)", "b");
    assert(asked(items, [a, b]) && !asked(parts, 1L) && asked(triggered, 2L));
    db.run("UPDATE item SET name='c' WHERE id=99");
    assert(!asked(items, [a, b]));
    db.run("DELETE FROM item WHERE id=1");
    assert(asked(items, [b]) && asked(parts, 0L));
    assert(db.get("INSERT INTO item (id, name) VALUES (1,'a') RETURNING id")["id"] == 1 && asked(items, [a, b]));

    // What a transaction read of its own writes goes when it is undone.
    assertThrown(db.tx({
        db.run("UPDATE item SET name='c'");
        assert(items[0].name == "c" && items[1].name == "c");
        throw new Exception("No.");
    }));
    assert(asked(items, [a, b]) && !asked(items, [a, b]));

    // Another connection's write is seen at once, by a transaction too.
    auto other = new DB(path);
    scope (exit) other.close();
    other.run("UPDATE item SET name='d' WHERE id=2");
    assert(asked(items, [a, Item(2, "d")]));
    other.run("UPDATE item SET name='e' WHERE id=2");
    db.tx({ assert(asked(items, [a, Item(2, "e")])); });
    // So is one committed on another thread, by what was read and by what was worked out from it, though both were asked for
    // over and over until that moment.
    {
        import core.atomic : atomicLoad, atomicStore;
        import core.sync.semaphore : Semaphore;

        long newest() => db.derive("newest", { return items[1].name[1 .. $].to!long; });
        other.run("UPDATE item SET name='e0' WHERE id=2");
        auto go = new Semaphore;
        shared int committed;
        auto elsewhere = new Thread({
            auto theirs = new DB(path);
            scope (exit) theirs.close();
            foreach (i; 1 .. 51)
            {
                go.wait();
                theirs.tx({ theirs.run("UPDATE item SET name=? WHERE id=2", "e" ~ i.to!string); });
                atomicStore(committed, i);
            }
        });
        elsewhere.isDaemon = true; // it waits for good when a check here fails
        elsewhere.start();
        foreach (i; 1 .. 51)
        {
            go.notify();
            while (atomicLoad(committed) < i) assert(items.length == 2 && newest >= i - 1);
            const now = Item(2, "e" ~ i.to!string);
            if (i % 2) assert(items == [a, now] && newest == i);
            else assert(newest == i && items == [a, now]);
        }
        elsewhere.join();
    }
    other.run("UPDATE item SET name='e' WHERE id=2");

    // What is worked out from reads is worked out again when any of them would be read again.
    size_t worked;
    long count() => db.derive("count", { worked++; return items.length + parts; });
    long twice() => db.derive("twice", { worked++; return 2 * count; });
    const n = count, before = worked;
    assert(count == n && twice == 2 * n && twice == 2 * n && worked == before + 1);
    db.run("INSERT INTO part (item_id) VALUES (2)");
    assert(twice == 2 * n + 2 && count == n + 1 && worked == before + 3);
    db.run("INSERT INTO messages (id) SELECT 1 WHERE 0");
    assert(twice == 2 * n + 2 && worked == before + 3);
    long byId(long id) => db.derive("item", {
        worked++;
        auto item = db.one!Item("SELECT * FROM item WHERE id=?", id);
        if (item.isNull) throw new Exception("No such item");
        return cast(long) item.get.name.length;
    }, id);
    assert(byId(1) == 1 && byId(1) == 1 && worked == before + 4 && byId(2) == 1 && worked == before + 5);
    assertThrown(byId(9));
    long when() => db.derive("when", { worked++; return db.get("SELECT unixepoch('now') n")["n"].get!long; });
    assert(when && when && worked == before + 8 && twice == 2 * n + 2 && worked == before + 8);

    // What does not depend on tables alone is always asked.
    db.run("DELETE FROM item");
    assert(asked(items, null) && asked(db.get("SELECT changes() n")["n"].get!long, 2L) && asked(db.get("SELECT changes() n")["n"].get!long, 2L));
    foreach (_; 0 .. 2) assert(asked(db.get("SELECT unixepoch('now') > 0 n")["n"].get!long, 1L));

    // Searching goes by the index's own table. Whether a search is kept is left open: an older SQLite reads its schema while it compiles one.
    long hits() => db.get("SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH 'hello'")["n"].get!long;
    foreach (_; 0 .. 2) asked(hits, 0L);
    db.run("INSERT INTO messages_fts (rowid, body) VALUES (1, 'hello there')");
    assert(asked(hits, 1L));
}

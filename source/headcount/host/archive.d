/**
 * Putting away the sessions a retired worker leaves in its backends' clients.
 *
 * The company notes each session of a backend that it makes, with the account and the profile it was written
 * to. Retiring a worker marks its sessions as waiting, and the host puts them away one at a time, each in that
 * same profile. Nothing else is ever put away: not a session that was taken in from outside, not the earlier
 * sessions its history came from, not a session noted under a profile that has since changed. Putting a session
 * away only hides it from the client's list. What the client wrote is untouched, and the company's own record
 * of the session is not involved.
 *
 * Asking a client takes seconds, so each is asked on a thread of its own, which reaches the host through its
 * mailbox. Work cut short stays waiting and is done after a restart.
 */
module headcount.host.archive;

import core.thread : Thread;
import core.time : Duration, hours, minutes;
import std.algorithm : map, min;
import std.array : array;
import std.conv : to;
import std.datetime.systime : Clock;
import std.datetime.timezone : UTC;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.agent : Account, AgentBackend, agentBackend, nativeProfile;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.types;
import headcount.db : found, now, timestamp;
import headcount.host.mailbox : Mailbox;

final class ThreadArchiver
{
    private Company company;
    private Mailbox mail;
    private void delegate(string) log;
    private bool busy;

    /// Tries before a session that cannot be put away is reported. Retiring the worker again starts over.
    enum ATTEMPTS = 5;
    private enum BACKOFF = 1.minutes, BACKOFF_MAX = 6.hours;

    /**
     * Puts one session away. Called on a thread of its own; the session's backend does it unless something else
     * is put here. `ready` is asked just before the client is told, and stops it when it answers no.
     */
    AgentBackend.Archived delegate(const Account a, string[string] env, string cwd, string runtime, string session, scope bool delegate() ready) put;

    this(Company company, Mailbox mail, void delegate(string) log)
    {
        this.company = company;
        this.mail = mail;
        this.log = log;
        put = (const Account a, string[string] env, string cwd, string runtime, string session, scope bool delegate() ready) {
            auto backend = agentBackend(runtime);
            if (backend is null) throw new Exception("No backend for " ~ runtime ~ ".");
            return backend.archive(a, env, cwd, session, ready);
        };
    }

    /// Whether a session is being put away now.
    bool working() const => busy;

    private static struct Row
    {
        long id, session, generation, attempts;
        StaffId staff;
        AccountId account;
        string runtime, thread, profile;

        string kind() const => runtime == "claude" ? "Claude session" : "Codex thread";
        string name() const => kind ~ " " ~ thread ~ " of S-" ~ session.to!string;
    }

    // Only this job's own rows: a later queuing, a cancellation or a revival makes everything it writes after that do nothing.
    private enum MINE = "id=? AND generation=? AND archive='pending'";

    /// Start on the session that has waited longest, when none is being put away.
    void pass()
    {
        if (busy) return;
        auto r = company.db.get("SELECT * FROM native_threads WHERE archive='pending' AND next_at<=? ORDER BY next_at, id LIMIT 1", now());
        if (!r.found) return;
        const row = Row(r["id"].get!long, r["session_id"].get!long, r["generation"].get!long, r["attempts"].get!long, StaffId(r["staff_id"].get!long),
            AccountId(r["account_id"].get!long), r["runtime"].get!string, r["thread_id"].get!string, r["profile"].get!string);
        Nullable!Account account;
        if (!due(row, account)) return;
        string[string] env;
        try env = company.accounts.environment(account);
        catch (Exception e) return retry(row, e.msg);
        const a = account.get, cwd = company.db.context is null ? "." : company.db.context.home;
        auto putter = put;
        busy = true;
        auto thread = new Thread({
            AgentBackend.Archived outcome;
            string failure;
            bool stopped;
            // The client was started for the account as it was: anything that has changed since stops it.
            bool ready()
            {
                bool go;
                mail.ask({
                    Nullable!Account current;
                    go = due(row, current);
                    if (go && (current.get.kind != a.kind || current.get.value != a.value))
                    {
                        retry(row, "Account " ~ current.get.name ~ " changed while archiving.");
                        go = false;
                    }
                    stopped = !go;
                });
                return go;
            }

            try outcome = putter(a, env, cwd, row.runtime, row.thread, &ready);
            catch (Throwable t) failure = t.msg.length ? t.msg : "It could not be archived.";
            mail.send({
                busy = false;
                if (stopped) return;
                if (failure.length) return retry(row, failure);
                settle(row, outcome);
            });
        });
        thread.isDaemon = true;
        thread.start();
    }

    /**
     * Whether a session is still to be put away, asked of the database each time and never of what a job read
     * earlier. It is still this queuing's and due; the session that made it has not been carried on; no session
     * in use runs in it; and its account is still there and still points to the profile it was made in. A worker
     * brought back into a new session does not keep its old ones from being put away.
     */
    private bool due(const Row row, out Nullable!Account account)
    {
        auto db = company.db;
        if (!db.get("SELECT 1 FROM native_threads WHERE " ~ MINE ~ " AND next_at<=?", row.id, row.generation, now()).found) return false;
        if (db.get("SELECT 1 FROM sessions WHERE id=? AND status IN ('queued','running','idle')", row.session).found)
        {
            db.run("UPDATE native_threads SET archive=NULL, generation=generation+1, next_at=NULL, error=NULL WHERE " ~ MINE, row.id, row.generation);
            return false;
        }
        if (db.get("SELECT 1 FROM sessions WHERE runtime=? AND sdk_session_id=? AND status IN ('queued','running','idle')", row.runtime, row.thread).found)
        {
            retry(row, "The " ~ row.kind ~ " belongs to a live session.");
            return false;
        }
        if (!db.get("SELECT 1 FROM accounts WHERE id=?", row.account).found)
        {
            fail(row, "Its account no longer exists.");
            return false;
        }
        const a = company.accounts.get(row.account);
        if (nativeProfile(a) != row.profile)
        {
            retry(row, "Account " ~ a.name ~ " now points to a different " ~ (row.runtime == "claude" ? "Claude" : "Codex") ~ " profile than the one the " ~ row.kind ~ " was created in.");
            return false;
        }
        account = a;
        return true;
    }

    private void settle(const Row row, AgentBackend.Archived outcome)
    {
        final switch (outcome)
        {
        case AgentBackend.Archived.unconfirmed: return retry(row, (row.runtime == "claude" ? "Claude Code" : "Codex") ~ " did not report the session as archived.");
        case AgentBackend.Archived.archived, AgentBackend.Archived.missing:
            const gone = outcome == AgentBackend.Archived.missing;
            company.db.run("UPDATE native_threads SET archive=?, archived_at=?, error=NULL, next_at=NULL WHERE " ~ MINE, gone ? "missing" : "archived", now(), row.id, row.generation);
            log("[thread-archive] " ~ (gone ? "found nothing to archive for " : "archived ") ~ row.name);
        }
    }

    private static string clip(string text, size_t most) => text.length > most ? text[0 .. most] : text;

    private void retry(const Row row, string why)
    {
        const attempts = row.attempts + 1;
        if (attempts >= ATTEMPTS) return fail(row, why, attempts);
        const wait = min(BACKOFF * (1L << (attempts - 1)), BACKOFF_MAX);
        company.db.run("UPDATE native_threads SET attempts=?, error=?, next_at=? WHERE " ~ MINE, attempts, clip(why, 2000), (Clock.currTime(UTC()) + wait).timestamp, row.id, row.generation);
        log("[thread-archive] " ~ row.name ~ " not archived (attempt " ~ attempts.to!string ~ "): " ~ why);
    }

    private void fail(const Row row, string why, long attempts = 0)
    {
        if (!attempts) attempts = row.attempts + 1;
        auto db = company.db;
        db.tx({
            if (!db.run("UPDATE native_threads SET archive='failed', attempts=?, error=?, next_at=NULL WHERE " ~ MINE, attempts, clip(why, 2000), row.id, row.generation).changes) return;
            auto worker = db.get("SELECT handle FROM staff WHERE id=?", row.staff);
            if (!worker.found) return;
            const handle = worker["handle"].get!string;
            company.events.emit(Emit(type: row.runtime ~ ".archive_failed", entity: company.refer(SessionId(row.session)),
                notify: company.org.managersOf(company.org.staff(row.staff)).map!(m => m.id).array,
                payload: Json(["thread": Json(row.thread), "attempts": Json(attempts)]),
                summary: "Could not archive " ~ row.kind ~ " " ~ row.thread ~ " of retired worker @" ~ handle ~ " (S-" ~ row.session.to!string ~ "): " ~ clip(why, 300)
                    ~ " Retire @" ~ handle ~ " again to retry."));
        });
        log("[thread-archive] gave up archiving " ~ row.name ~ ": " ~ why);
    }
}

unittest
{
    import core.time : seconds;
    import std.algorithm : canFind, startsWith;

    import headcount.agent : AccountKind;
    import headcount.company : testCompany, testPosition;
    import headcount.company.accounts : AccountSpec;
    import headcount.company.org : Hire;

    auto company = testCompany();
    scope (exit) company.close();
    AccountSpec spec = {name: "codex-main", provider: "codex", kind: AccountKind.profile, value: "C:/profiles/codex"};
    company.accounts.define(spec);
    const account = company.accounts.get("codex-main");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    auto db = company.db;
    long session(string status, string native = null) => db.insert("INSERT INTO sessions (staff_id,status,runtime,sdk_session_id,created_at,updated_at) VALUES (?,?,'codex',?,?,?)",
        ada, status, native.length ? Nullable!string(native) : Nullable!string.init, now(), now());
    long noted(long of, string thread, string profile = null) => db.insert("INSERT INTO native_threads (runtime,thread_id,session_id,staff_id,account_id,profile,created_at,archive,next_at) "
        ~ "VALUES ('codex',?,?,?,?,?,?,'pending',?)", thread, of, ada, account.id, profile.length ? profile : nativeProfile(account), now(), "2026-01-01T00:00:00.000Z");
    auto state(long id) => db.get("SELECT archive, attempts, error, next_at, archived_at FROM native_threads WHERE id=?", id);

    auto mail = new Mailbox;
    string[] said, asked;
    auto archiver = new ThreadArchiver(company, mail, (line) { said ~= line; });
    AgentBackend.Archived answer = AgentBackend.Archived.archived;
    string breaks;
    void delegate() meanwhile;
    archiver.put = (const Account a, string[string] env, string cwd, string runtime, string thread, scope bool delegate() ready) {
        if (meanwhile !is null) mail.ask(meanwhile);
        if (!ready()) return AgentBackend.Archived.unconfirmed;
        asked ~= runtime ~ " " ~ thread ~ " in " ~ a.value;
        if (breaks.length) throw new Exception(breaks);
        return answer;
    };
    void work()
    {
        archiver.pass();
        while (archiver.working)
        {
            assert(mail.wait(20.seconds), "the archiver never finished");
            mail.drain();
        }
    }

    // A session that is over is put away in the profile it was made in; one the client no longer holds is noted as missing.
    const done = session("done"), first = noted(done, "t-1");
    work();
    assert(asked == ["codex t-1 in C:/profiles/codex"] && state(first)["archive"] == "archived" && state(first)["archived_at"].type == Json.Type.string
        && said[$ - 1] == "[thread-archive] archived Codex thread t-1 of S-" ~ done.to!string);
    answer = AgentBackend.Archived.missing;
    const second = noted(done, "t-2");
    work();
    assert(state(second)["archive"] == "missing" && said[$ - 1].startsWith("[thread-archive] found nothing to archive for Codex thread t-2"));
    answer = AgentBackend.Archived.archived;

    // A session carried on again keeps its own; one in use elsewhere, or made in a profile the account has left, waits and is tried again.
    asked = null;
    const kept = noted(session("idle"), "t-3");
    work();
    assert(!asked.length && state(kept)["archive"].type == Json.Type.null_);
    session("idle", "t-4");
    const used = noted(done, "t-4");
    work();
    assert(!asked.length && state(used)["archive"] == "pending" && state(used)["attempts"] == 1 && state(used)["error"] == "The Codex thread belongs to a live session."
        && state(used)["next_at"].get!string > now());
    const moved = noted(done, "t-5", "another-profile");
    work();
    assert(!asked.length && state(moved)["error"].get!string.startsWith("Account codex-main now points to a different Codex profile than the one the Codex thread was created in."));

    // What changes while the client starts stops it before it is told anything.
    const late = noted(done, "t-6");
    meanwhile = { db.run("UPDATE native_threads SET archive=NULL, generation=generation+1 WHERE id=?", late); };
    work();
    meanwhile = null;
    assert(!asked.length && state(late)["archive"].type == Json.Type.null_ && state(late)["attempts"] == 0);

    // A failure is tried again, a little later each time, and after the last try its managers are told how to start over.
    breaks = "thread/archive: timed out";
    const stuck = noted(done, "t-7");
    foreach (attempt; 1 .. ThreadArchiver.ATTEMPTS + 1)
    {
        db.run("UPDATE native_threads SET next_at='2026-01-01T00:00:00.000Z' WHERE id=?", stuck);
        work();
        assert(state(stuck)["attempts"] == attempt && state(stuck)["archive"] == (attempt < ThreadArchiver.ATTEMPTS ? "pending" : "failed"));
    }
    assert(asked.length == ThreadArchiver.ATTEMPTS && said[$ - 1] == "[thread-archive] gave up archiving Codex thread t-7 of S-" ~ done.to!string ~ ": thread/archive: timed out");
    auto told = db.get("SELECT e.summary FROM events e JOIN notices n ON n.event_id=e.id WHERE e.type='codex.archive_failed' AND n.staff_id=?", manu);
    assert(told["summary"] == "Could not archive Codex thread t-7 of retired worker @ada (S-" ~ done.to!string ~ "): thread/archive: timed out Retire @ada again to retry.");
    // An account that is gone cannot be waited for.
    const orphan = db.insert("INSERT INTO native_threads (runtime,thread_id,session_id,staff_id,account_id,profile,created_at,archive,next_at) VALUES ('codex','t-8',?,?,999,'p',?,'pending',?)",
        done, ada, now(), "2026-01-01T00:00:00.000Z");
    work();
    assert(state(orphan)["archive"] == "failed" && state(orphan)["error"] == "Its account no longer exists.");

    // Claude Code's mark is a file beside the transcript, in the profile named; a profile without the transcript has nothing to put away.
    import std.file : exists, mkdirRecurse, readText, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import headcount.agent.externals : codexArchived;
    import headcount.rawjson : Raw;

    const root = buildPath(tempDir, "headcount-archive-test");
    if (root.exists) rmdirRecurse(root);
    scope (exit) rmdirRecurse(root);
    AccountSpec other = {name: "claude-main", provider: "claude", kind: AccountKind.profile, value: buildPath(root, "claude")};
    company.accounts.define(other);
    const claude = company.accounts.get("claude-main");
    const project = buildPath(root, "claude", "projects", "C--work");
    mkdirRecurse(project);
    write(buildPath(project, "abc-1.jsonl"), "{}\n");
    auto backend = agentBackend("claude");
    assert(backend.archives && backend.archive(claude, null, root, "abc-1", () => true) == AgentBackend.Archived.archived);
    auto mark = Raw.parse(readText(buildPath(project, "abc-1", "archived.json")));
    assert(mark["archived"].truthy && mark["by"].str == "sdk" && mark["at"].str.length == 24 && readText(buildPath(project, "abc-1.jsonl")) == "{}\n");
    assert(backend.archive(claude, null, root, "abc-2", () => true) == AgentBackend.Archived.missing);
    write(buildPath(project, "abc-3.jsonl"), "{}\n");
    assert(backend.archive(claude, null, root, "abc-3", () => false) == AgentBackend.Archived.unconfirmed && !buildPath(project, "abc-3").exists);

    // Codex's archive folder holds a thread when a file there is named for it and says so itself.
    const put = buildPath(root, "codex", "archived_sessions");
    mkdirRecurse(put);
    write(buildPath(put, "rollout-2026-12-20T01-00-00-t-1.jsonl"), `{"type":"session_meta","payload":{"id":"t-1"}}` ~ "\n{}\n");
    write(buildPath(put, "rollout-2026-12-20T01-00-00-t-2.jsonl"), `{"type":"session_meta","payload":{"id":"other"}}` ~ "\n");
    assert(codexArchived(buildPath(root, "codex"), "t-1") && !codexArchived(buildPath(root, "codex"), "t-2") && !codexArchived(buildPath(root, "nowhere"), "t-1"));
}

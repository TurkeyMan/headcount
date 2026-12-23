/**
 * Deleting a worker's records.
 *
 * What goes is what was theirs alone: their sessions with the records, logs, homes and the backends' own
 * transcripts of them, their notices, subscriptions, notes and seats. What others rely on stays under the
 * worker's own staff ID, which becomes a tombstone: renamed, shown as a deleted worker, stripped of name,
 * persona and settings. One tombstone for each worker keeps different people different, so that a landing
 * one requested and another reviewed never reads as reviewed by its author. Rows that point at a session
 * move to one stub session of the tombstone, so costs still add up. The old handle is never given out
 * again; text that mentions it is not rewritten.
 *
 * The database side is one transaction, and every refusal comes before its first write. Files go after it
 * commits. They cannot be put back, so a file that would not go is reported and kept on record, never undone.
 */
module headcount.company.deletion;

import std.algorithm : map;
import std.array : array, join;
import std.conv : to;
import std.file : exists, remove;
import std.path : buildPath, dirName;
import std.typecons : Nullable;

import vibe.data.json : Json;
import vibe.data.serialization : embedNullable;

import headcount.agent : Account, agentBackend, AgentBackend, profileDir, RecordLine;
import headcount.db : DB, found, now;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.homecleanup : present, removeTreeWithin;
import headcount.company.types;
import headcount.records : provenance;

/// What deleting a worker did.
struct Deleted
{
    /// How many rows of each kind went.
    static struct Removed
    {
        long sessions, notices, subscriptions, context, rest_notes, seats, native_threads, expertise;
    }

    string deleted;
    @embedNullable Nullable!bool retired_first;
    string now_shown_as, tombstone;
    long sessions_deleted;
    Nullable!string stub_session;
    Removed removed;
    long files_removed;
    @embedNullable Nullable!(string[]) files_failed, native_unresolved;
    @embedNullable Nullable!string recovery;
}

final class Deletion
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    // What the transaction settles for the removal of files that follows it.
    private static struct Plan
    {
        StaffId id;
        string handle, tombstone;
        Nullable!SessionId stub;
        Session[] sessions;
        AgentBackend.Transcripts[] native;
        Deleted.Removed removed;
        bool retiredNow;
    }

    /**
     * Delete an agent's records, retiring them first if they are not yet retired for good, with every guard
     * of a retirement. Only a human may. Refused while they hold open work, a landing or review round that
     * has not finished, or a session that has not ended.
     */
    Deleted remove(StaffId by, string handle)
    {
        auto plan = db.tx(() => settle(by, handle));

        // Homes are removed only from inside the homes folder.
        long files;
        string[] failed, unresolved;
        void attempt(string what, scope bool delegate() act)
        {
            try
            {
                if (act()) ++files;
            }
            catch (Exception e) failed ~= what ~ ": " ~ e.msg;
        }

        auto context = db.context;
        foreach (s; plan.sessions)
        {
            if (context is null) break;
            auto records = company.records;
            records.forget(s.id.value);
            foreach (f; [records.path(s.id.value), records.compressedPath(s.id.value), buildPath(context.logsDir, "S-" ~ s.id.to!string ~ ".log")])
                if (exists(f)) attempt(f, {
                    .remove(f);
                    return true;
                });
            const home = s.home_dir.get("");
            if (home.length) attempt(home, {
                if (!present(home)) return false;
                // A prune that fails stays on record for the host to try again; it is reported here too.
                auto removal = company.homeCleanup.remove(home, context.homesDir, company.homeCleanup.trustedRepositories);
                foreach (f; removal.pruneFailed) failed ~= "git worktree prune " ~ f ~ " (retried by the host)";
                return true;
            });
        }
        foreach (t; plan.native)
        {
            if (t.unresolved.length) unresolved ~= t.unresolved;
            foreach (f; t.files) attempt(f, {
                if (exists(f)) .remove(f);
                return true;
            });
            // A subagent folder holds only transcripts; it too is removed without following any link.
            foreach (d; t.dirs) attempt(d, () => removeTreeWithin(d, dirName(d)));
        }

        // What is left on disk stays where an operator can find it: paths only, nothing of what the files held.
        const incomplete = failed.length || unresolved.length;
        if (incomplete)
            company.events.emit(Emit(type: "staff.delete_incomplete", entity: company.refer(plan.id), actor: by,
                summary: "Deleting the records of @" ~ plan.handle ~ " left " ~ counted(failed.length, "file") ~ " in place and " ~ counted(unresolved.length, "native transcript")
                    ~ " unresolved. Remove them by hand after checking each path; deleting again is not possible.",
                payload: Json(["files_failed": texts(failed), "native_unresolved": texts(unresolved)])));

        Deleted done = {deleted: "@" ~ plan.handle, now_shown_as: DELETED_WORKER_NAME, tombstone: "@" ~ plan.tombstone, sessions_deleted: plan.sessions.length,
            removed: plan.removed, files_removed: files};
        if (plan.retiredNow) done.retired_first = true;
        if (!plan.stub.isNull) done.stub_session = "S-" ~ plan.stub.get.to!string;
        if (failed.length) done.files_failed = failed;
        if (unresolved.length) done.native_unresolved = unresolved;
        if (incomplete)
            done.recovery = "The records are deleted; deleting again is not possible. Check each listed path and remove it by hand if it belongs to this worker "
                ~ "(a link: remove the link itself, never its target). The list is kept in the staff.delete_incomplete event.";
        return done;
    }

    private static string counted(size_t n, string what) => n.to!string ~ " " ~ what ~ (n == 1 ? "" : "s");
    private static Json texts(const string[] all) => Json(all.map!(t => Json(t)).array);

    // Everything the database is to forget, in one transaction.
    private Plan settle(StaffId by, string handle)
    {
        const me = company.org.staff(by), who = company.org.staff(handle);
        const at = "@" ~ who.handle;
        if (me.kind != StaffKind.human) fail("Only a human can delete a worker.");
        if (who.kind != StaffKind.agent) fail(at ~ " is a human; only agents can be deleted.");
        if (who.id == me.id) fail("You cannot delete yourself.");
        Plan plan = {id: who.id, handle: who.handle, tombstone: DELETED_HANDLE_PREFIX ~ who.id.to!string};
        plan.retiredNow = who.admin_retired_at.isNull || who.status != StaffStatus.retired;
        if (plan.retiredNow) company.workers.retireChecked(me, who, true);

        const id = who.id;
        string blocked(Args...)(string sql, Args args)
        {
            auto row = db.get(sql, args);
            return row.found ? row["ref"].to!string : null;
        }

        if (db.get("SELECT 1 FROM company WHERE owner_id=?", id).found) fail(at ~ " owns the company record.");
        if (const x = blocked("SELECT 'P:'||slug ref FROM projects WHERE lead_id=?", id)) fail(at ~ " leads project " ~ x ~ ". Give it a new lead first.");
        if (const x = blocked("SELECT '@'||handle ref FROM staff WHERE manager_id=? AND status<>'retired' AND deleted_at IS NULL", id))
            fail(x ~ " reports to " ~ at ~ ". Give them another manager first.");
        if (const x = blocked("SELECT p.slug ref FROM seats s JOIN positions p ON p.id=s.position_id WHERE s.staff_id=? AND (s.until IS NULL OR s.until>?)", id, now()))
            fail(at ~ " still holds a seat in " ~ x ~ ".");
        if (const x = blocked(`SELECT 'T-'||t.id ref FROM tickets t WHERE t.status NOT IN ('done','cancelled') AND (t.assignee_id=? OR t.owner_id=? OR EXISTS
                (SELECT 1 FROM items i WHERE i.owner_type='ticket' AND i.owner_id=t.id AND i.reviewer_id=? AND i.state='open')) ORDER BY t.id`, id, id, id))
            fail(at ~ " is on open ticket " ~ x ~ ". Reassign it or close it first.");
        if (const x = blocked("SELECT 'D-'||id ref FROM requests WHERE status='open' AND (asker_id=? OR to_id=?) ORDER BY id", id, id))
            fail(at ~ " has open request " ~ x ~ ". Answer or withdraw it first.");
        if (const x = blocked(`SELECT '#'||id ref FROM landings WHERE (requester_id=? OR reviewer_id=?)
                AND state IN ('queued','checking','publishing','restart_pending','restart_failed','blocked') ORDER BY id`, id, id))
            fail(at ~ " is on landing " ~ x ~ ", which has not finished. Wait for it to land or be withdrawn.");
        if (const x = blocked(`SELECT 'T-'||ticket_id||' round '||round ref FROM review_rounds WHERE (requester_id=? OR reviewer_id=?)
                AND submitted_at IS NULL AND superseded_at IS NULL ORDER BY ticket_id`, id, id))
            fail(at ~ " is on review round " ~ x ~ ", which is still pending.");
        if (const x = blocked("SELECT 'S-'||id ref FROM sessions WHERE staff_id=? AND status NOT IN ('done','failed') ORDER BY id", id))
            fail(x ~ " of " ~ at ~ " has not finished. Wait for it to end, then delete.");

        plan.sessions = db.list!Session("SELECT * FROM sessions WHERE staff_id=? ORDER BY id", id);
        // The IDs come from the table and are whole numbers, so they are written into the statements as they are.
        const list = "(" ~ (plan.sessions.length ? plan.sessions.map!(s => s.id.to!string).join(",") : "NULL") ~ ")";
        const when = now();
        // Where the backends kept their transcripts is worked out now, while the accounts are as they were.
        foreach (s; plan.sessions) plan.native ~= transcriptsOf(s, list);

        // One stub session holds what other records point at: cost, command results, requests, vault items, where tickets came from.
        enum pointing = ["ledger", "command_results", "requests", "vault"];
        bool linked;
        if (plan.sessions.length)
        {
            foreach (t; pointing) linked |= db.get("SELECT 1 FROM " ~ t ~ " WHERE session_id IN " ~ list).found;
            linked |= db.get("SELECT 1 FROM tickets WHERE origin_session_id IN " ~ list).found;
            linked |= db.get("SELECT 1 FROM events WHERE entity_type='session' AND entity_id IN " ~ list ~ " AND type<>'session.input'").found;
        }
        if (linked)
        {
            auto totals = db.get("SELECT COALESCE(SUM(turns),0) turns, COALESCE(SUM(cost_usd),0) cost, MIN(created_at) first FROM sessions WHERE id IN " ~ list);
            const stub = db.insert("INSERT INTO sessions (staff_id,status,turns,cost_usd,summary,created_at,updated_at,ended_at) VALUES (?,?,?,?,?,?,?,?)",
                id, "done", totals["turns"].to!long, totals["cost"].to!double,
                "Sessions of a deleted worker (" ~ plan.sessions.length.to!string ~ "); their transcripts were deleted.",
                totals["first"].type == Json.Type.string ? totals["first"].get!string : when, when, when);
            plan.stub = SessionId(stub);
            foreach (t; pointing) db.run("UPDATE " ~ t ~ " SET session_id=? WHERE session_id IN " ~ list, stub);
            db.run("UPDATE tickets SET origin_session_id=? WHERE origin_session_id IN " ~ list, stub);
            // Their sessions' events stay as history on the stub, without what could quote a prompt.
            db.run("UPDATE events SET entity_id=?, summary='A deleted worker''s session: '||type, payload='{}' WHERE entity_type='session' AND entity_id IN " ~ list
                ~ " AND type<>'session.input'", stub);
        }
        // What a person typed into their session is transcript: it goes, with its notices.
        const typed = db.all("SELECT id FROM events WHERE entity_type='session' AND entity_id IN " ~ list ~ " AND type='session.input'").map!(e => e["id"].to!long.to!string).join(",");
        if (typed.length)
        {
            db.run("DELETE FROM notices WHERE event_id IN (" ~ typed ~ ")");
            db.run("DELETE FROM events WHERE id IN (" ~ typed ~ ")");
        }

        plan.removed.sessions = plan.sessions.length;
        plan.removed.notices = db.run("DELETE FROM notices WHERE staff_id=? OR claimed_session IN " ~ list, id).changes;
        plan.removed.subscriptions = db.run("DELETE FROM subscriptions WHERE staff_id=?", id).changes;
        plan.removed.context = db.run("DELETE FROM context WHERE owner_type='staff' AND owner_id=?", id).changes;
        plan.removed.rest_notes = db.run("DELETE FROM rest_notes WHERE staff_id=? OR session_id IN " ~ list, id).changes;
        plan.removed.seats = db.run("DELETE FROM seats WHERE staff_id=?", id).changes;
        plan.removed.native_threads = db.run("DELETE FROM native_threads WHERE staff_id=?", id).changes;
        plan.removed.expertise = db.run("DELETE FROM taggings WHERE entity_type='staff' AND entity_id=?", id).changes;
        // Retired workers who reported to them fall back on their position's line, not on a tombstone.
        db.run("UPDATE staff SET manager_id=NULL WHERE manager_id=? AND id<>?", id, id);
        db.run("DELETE FROM sessions WHERE id IN " ~ list);
        db.run("INSERT INTO reserved_handles (handle,staff_id,reserved_at) VALUES (?,?,?)", who.handle, id, when);
        db.run("UPDATE staff SET handle=?, name=?, name_custom=1, persona=NULL, model=NULL, account_id=NULL, manager_id=NULL, broadcast_wake=0, start_error=NULL, "
            ~ "start_error_at=NULL, deleted_at=? WHERE id=?", plan.tombstone, DELETED_WORKER_NAME, when, id);

        // Who did it and how much went; nothing of what it held.
        auto payload = Json.emptyObject;
        static foreach (field; __traits(allMembers, Deleted.Removed)) payload[field] = __traits(getMember, plan.removed, field);
        payload["stub_session"] = plan.stub.isNull ? Json(null) : Json(plan.stub.get.value);
        company.events.emit(Emit(type: "staff.deleted", entity: company.refer(id), actor: by, payload: payload,
            summary: "@" ~ me.handle ~ " " ~ (plan.retiredNow ? "retired and deleted" : "deleted the records of retired") ~ " worker " ~ at ~ " (now @" ~ plan.tombstone ~ "): "
                ~ counted(plan.sessions.length, "session") ~ " and their transcripts."));
        return plan;
    }

    /**
     * The backends' own transcripts of one session: every backend session it ran as, each under the account it
     * ran under. One that a session being kept also uses is left alone.
     */
    private AgentBackend.Transcripts[] transcriptsOf(const Session s, string deleting)
    {
        import std.regex : ctRegex, matchFirst;

        const name = "S-" ~ s.id.to!string;
        AgentBackend.Transcripts[] all;
        void unresolved(string why) { all ~= AgentBackend.Transcripts(null, null, name ~ ": " ~ why); }

        Nullable!Account current;
        if (!s.account_id.isNull) current = db.one!Account("SELECT * FROM accounts WHERE id=?", s.account_id.get);
        const(RecordLine)[] lines;
        bool hasRecord;
        if (db.context !is null)
        {
            auto records = company.records;
            hasRecord = exists(records.path(s.id.value)) || exists(records.compressedPath(s.id.value));
            try lines = records.lines(s.id.value);
            catch (Exception e)
                unresolved("its record could not be read (" ~ e.msg ~ "); native transcripts beyond its current one are unknown");
        }
        const nid = s.sdk_session_id.get("");
        if (!hasRecord && nid.length) unresolved("has no record, so only its current native transcript is known; earlier segments, if any, were not found");

        auto ran = provenance(lines, s.runtime.get(""), nid, current.isNull ? Nullable!string.init : Nullable!string(current.get.name));
        foreach (u; ran.unproven)
            unresolved("native session " ~ u.nid ~ " (" ~ u.runtime ~ ") appears in the record without a marker saying which account it ran under; left alone");
        foreach (r; ran.proven)
        {
            const native = "native session " ~ r.nid;
            if (db.get("SELECT 1 FROM sessions WHERE sdk_session_id=? AND id NOT IN " ~ deleting, r.nid).found)
            {
                unresolved(native ~ " is also used by a session that is kept; left alone");
                continue;
            }
            Nullable!Account account;
            if (!r.account.isNull)
            {
                account = db.one!Account("SELECT * FROM accounts WHERE name=?", r.account.get);
                if (account.isNull)
                {
                    unresolved(native ~ " ran under account \"" ~ r.account.get ~ "\", which no longer exists; its transcript location is unknown");
                    continue;
                }
            }
            // A backend's own ID is trusted to build a path from only when it is a UUID, which can widen no match.
            if (r.nid.matchFirst(ctRegex!(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`, "i")).empty)
            {
                unresolved("runtime session id is not a UUID; its native transcript was left alone");
                continue;
            }
            auto backend = agentBackend(r.runtime);
            if (backend is null)
            {
                unresolved("unknown runtime " ~ r.runtime ~ "; native transcript left alone");
                continue;
            }
            auto found = backend.transcripts(r.nid, s.home_dir.get(""), account.isNull ? backend.defaultProfileDir : profileDir(account.get));
            if (found.unresolved.length) found.unresolved = name ~ ": " ~ found.unresolved;
            all ~= found;
        }
        return all;
    }
}

unittest
{
    import std.algorithm : canFind;
    import std.exception : collectExceptionMsg;
    import std.file : mkdirRecurse, rmdirRecurse, tempDir, write;

    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;

    const root = buildPath(tempDir, "headcount-deletion-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    auto company = testCompany();
    scope (exit) company.close();
    company.db.context = new CompanyContext(root, "main");
    auto context = company.db.context;
    const pool = testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent, position: "coder", manager: "manu")).id;

    assert(collectExceptionMsg(company.deletion.remove(ada, "bob")) == "Only a human can delete a worker.");
    assert(collectExceptionMsg(company.deletion.remove(manu, "manu")) == "@manu is a human; only agents can be deleted.");

    // Open work refuses the delete through the retirement's own guard, and nothing is written.
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Count rows", assignee: "ada"));
    assert(collectExceptionMsg(company.deletion.remove(manu, "ada")) == "@ada is assigned to open ticket T-" ~ ticket.to!string ~ ". Reassign it or close it before deleting them.");
    assert(company.org.staff("ada").status != StaffStatus.retired);
    company.db.run("UPDATE tickets SET status='cancelled' WHERE id=?", ticket);

    // An ended session with a record, a log, a home, a transcript under a profile account, cost on the ledger and a typed prompt.
    enum nid = "11111111-2222-3333-4444-555555555555";
    const profile = buildPath(root, "profile"), home = buildPath(context.homesDir, "S-1-ada");
    const account = company.db.insertAccount("work", "claude", "config_dir", profile, "", now());
    const session = company.db.insert("INSERT INTO sessions (staff_id,status,sdk_session_id,home_dir,runtime,account_id,turns,cost_usd,created_at,updated_at,ended_at) "
        ~ "VALUES (?,'done',?,?,'claude',?,3,1.5,?,?,?)", ada, nid, home, account, now(), now(), now());
    mkdirRecurse(buildPath(home, "work"));
    write(buildPath(home, "work", "notes.txt"), "x");
    mkdirRecurse(context.logsDir);
    const log = buildPath(context.logsDir, "S-" ~ session.to!string ~ ".log");
    write(log, "log");
    company.records.mark(session, `{"type":"segment","runtime":"claude","nid":"` ~ nid ~ `"}`);
    const transcript = company.deletion.transcriptsOf(company.db.one!Session("SELECT * FROM sessions WHERE id=?", session).get, "(" ~ session.to!string ~ ")");
    assert(transcript.length == 1 && !transcript[0].files.length && !transcript[0].unresolved.length);
    string project;
    foreach (char c; home) project ~= (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ? c : '-';
    const native = buildPath(profile, "projects", project, nid ~ ".jsonl"), subagents = buildPath(profile, "projects", project, nid);
    mkdirRecurse(subagents);
    write(native, "{}");
    write(buildPath(subagents, "agent.jsonl"), "{}");
    company.db.run("INSERT INTO ledger (session_id,staff_id,cost_usd,at) VALUES (?,?,1.5,?)", session, ada, now());
    company.events.emit(Emit(type: "session.input", entity: company.refer(SessionId(session)), actor: manu, summary: "secret words", notify: [ada]));
    company.events.emit(Emit(type: "session.ended", entity: company.refer(SessionId(session)), actor: ada, summary: "ended: secret words"));
    company.db.run("UPDATE notices SET delivered_at=? WHERE staff_id=?", now(), ada);

    auto done = company.deletion.remove(manu, "ada");
    const tombstone = DELETED_HANDLE_PREFIX ~ ada.to!string;
    assert(done.deleted == "@ada" && done.retired_first.get && done.tombstone == "@" ~ tombstone && done.now_shown_as == "Deleted worker");
    assert(done.sessions_deleted == 1 && done.removed.sessions == 1 && done.removed.seats == 1 && done.files_failed.isNull && done.recovery.isNull, done.files_failed.get(null).join("; "));
    // The record, the log, the home, the transcript and its subagent folder.
    assert(done.files_removed == 5 && !exists(home) && !exists(log) && !exists(native) && !exists(subagents) && !exists(company.records.path(session)));
    // The cost stays, on a stub session of the tombstone; the session and what was typed into it are gone.
    const stub = done.stub_session.get[2 .. $].to!long;
    assert(company.db.get("SELECT session_id FROM ledger")["session_id"] == stub && !company.db.get("SELECT 1 FROM sessions WHERE id=?", session).found);
    auto kept = company.db.get("SELECT staff_id, turns, cost_usd, status FROM sessions WHERE id=?", stub);
    assert(kept["staff_id"] == ada.value && kept["turns"] == 3 && kept["cost_usd"].to!double == 1.5 && kept["status"] == "done");
    assert(!company.db.get("SELECT 1 FROM events WHERE summary LIKE '%secret%'").found);
    assert(company.db.get("SELECT summary FROM events WHERE type='session.ended'")["summary"] == "A deleted worker's session: session.ended");
    auto gone = company.db.get("SELECT handle, name, deleted_at FROM staff WHERE id=?", ada);
    assert(gone["handle"] == tombstone && gone["name"] == "Deleted worker" && gone["deleted_at"].type == Json.Type.string);
    assert(company.db.get("SELECT summary FROM events WHERE type='staff.deleted'")["summary"]
        == "@manu retired and deleted worker @ada (now @" ~ tombstone ~ "): 1 session and their transcripts.");
    // The handle is never given out again.
    assert(collectExceptionMsg(company.org.hire(Hire(handle: "ada", kind: StaffKind.agent))).canFind("ada"));

    // A transcript that cannot be pinned down is reported and kept on record, not guessed at.
    company.db.insert("INSERT INTO sessions (staff_id,status,sdk_session_id,runtime,created_at,updated_at,ended_at) VALUES (?,'done','thread-7','codex',?,?,?)", bob, now(), now(), now());
    auto second = company.deletion.remove(manu, "bob");
    assert(second.native_unresolved.get.length == 2 && second.native_unresolved.get[1].canFind("is not a UUID") && second.stub_session.isNull && second.recovery.get.length);
    assert(company.db.get("SELECT summary FROM events WHERE type='staff.delete_incomplete'")["summary"].get!string.canFind("left 0 files in place and 2 native transcripts unresolved"));
}

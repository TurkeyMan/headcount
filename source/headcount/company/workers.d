/**
 * Temporary workers: agents hired from a pool for one piece of work, retired when it is done and brought
 * back when someone turns to them again.
 */
module headcount.company.workers;

import std.algorithm : any, filter, map;
import std.array : array, join;
import std.conv : to;
import std.datetime.systime : Clock, SysTime;
import std.datetime.timezone : UTC;
import std.string : strip;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;
import vibe.data.serialization : embedNullable;

import headcount.agent : Account, nativeProfile, WakeCause;
import headcount.company : Company;
import headcount.company.events : BROADCAST_TYPE, Emit;
import headcount.company.org : Hire, REVIVAL_HOLD, StaffPatch;
import headcount.company.sessions : Queue, switchState;
import headcount.company.startup : entry, Entry;
import headcount.company.tickets : TicketPatch;
import headcount.company.types;
import headcount.db : DB, found, now, parseTime, timestamp;
import headcount.notices : awarenessNoticeSql, QUIET_TYPES;

/// A request for a new worker.
struct Spawn
{
    StaffId by;
    string position; /// the pool to hire from
    TicketId ticket; /// the ticket it takes, if any
    string brief; /// more about the ticket, or the whole task when there is none
    string model, account; /// its own, in place of what the pool offers
    Nullable!string effort;
}

/// A worker just spawned.
struct Spawned
{
    string worker, session;
    Nullable!string ticket;
    @embedNullable Nullable!Json selection; /// what its session runs on and why
}

final class Workers
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        this.db = company.db;
    }

    /**
     * Hire a worker from a pool and queue its first session. A manager may spawn for anything. The lead of an
     * epic, its owner or assignee, may spawn only for that epic's tickets. The worker reports to whoever
     * spawned it, so word of a failure reaches them.
     */
    Spawned spawn(Spawn p)
    {
        return db.tx({
            const boss = company.org.staff(p.by);
            const pool = company.org.position(p.position);
            const name = "T-" ~ p.ticket.to!string;
            if (!company.org.canManage(boss))
            {
                Nullable!Ticket epic;
                if (p.ticket) epic = epicLedBy(p.ticket, boss.id);
                if (epic.isNull)
                    fail(p.ticket ? "You may spawn workers only for sub-tickets of an epic you own or are assigned; " ~ name ~ " is not one. Ask your manager."
                        : "Your position is not allowed to spawn workers. Ask your manager.");
                // A worker on an epic would lead it and could spawn in turn: who leads an epic is for a manager to say.
                if (company.tickets.get(p.ticket).kind == TicketKind.epic)
                    fail(name ~ " is itself an epic. A manager appoints its lead; you may spawn workers for its tasks once it has one, or ask your manager.");
                // A ticket farmed out from a checklist has no parent. Giving it one sends word of its progress to the epic's owner and assignee.
                if (company.tickets.get(p.ticket).parent_id.isNull)
                {
                    db.run("UPDATE tickets SET parent_id=? WHERE id=?", epic.get.id, p.ticket);
                    company.tickets.log(p.ticket, p.by, "change", "under T-" ~ epic.get.id.to!string ~ " (farmed out from it)");
                }
            }
            if (pool.kind != PositionKind.worker)
            {
                const pools = company.org.positions.filter!(x => x.kind == PositionKind.worker).map!(x => x.slug).join(", ");
                fail(pool.slug ~ " is a standing position, not a worker pool. Worker pools: " ~ (pools.length ? pools : "(none defined)"));
            }
            const named = nameFor(pool, p.ticket);
            const worker = company.org.hire(Hire(handle: named.handle, name: named.name, kind: StaffKind.agent, position: pool.slug, manager: boss.handle, by: p.by));
            if (p.model.length || p.account.length)
                company.org.set(worker.handle, StaffPatch(p.model.length ? Nullable!string(p.model) : Nullable!string.init, p.account.length ? Nullable!string(p.account) : Nullable!string.init));

            const guided = !company.kb.startupGuidance().isNull;
            string prompt = p.brief;
            if (p.ticket)
                prompt = guided ? entry(Entry.assignment, ["task.ticket": name, "task.additionalbrief": prompt.length ? "\n\n" ~ prompt : ""])
                    : ("You have been assigned ticket " ~ name ~ ". Read it with ticket_get and assess the underlying issue before choosing an approach.\n\n" ~ prompt).strip;
            else if (prompt.length && guided) prompt = entry(Entry.brief, ["task.brief": prompt]);
            if (!prompt.length) fail("Give the worker a ticket_id, a brief, or both");
            const session = company.sessions.queue(worker.id, prompt, Queue(ticket: p.ticket, effort: p.effort));
            // Assigned once the session is queued, so that its first prompt alone carries the assignment and no notice repeats it.
            if (p.ticket) company.tickets.update(p.ticket, p.by, TicketPatch(assignee: Nullable!string(worker.handle)));

            Spawned made = {worker: "@" ~ worker.handle, session: "S-" ~ session.to!string, ticket: p.ticket ? Nullable!string(name) : Nullable!string.init};
            auto chosen = db.get("SELECT payload FROM events WHERE type='session.selected' AND entity_type='session' AND entity_id=? ORDER BY id DESC LIMIT 1", session);
            if (chosen.found) made.selection = parseJsonString(chosen["payload"].get!string);
            return made;
        });
    }

    /**
     * The open epic through which someone leads a ticket: one they own or are assigned, set up by a manager,
     * that the ticket sits under or whose checklist a manager farmed it out from. Null when there is none.
     */
    Nullable!Ticket epicLedBy(TicketId ticketId, StaffId staffId)
    {
        bool byManager(StaffId id) => id && company.org.canManage(company.org.staff(id));
        const parent = company.tickets.get(ticketId).parent_id;
        foreach (epic; db.list!Ticket("SELECT e.* FROM tickets e WHERE e.kind='epic' AND e.status NOT IN ('done','cancelled') AND (e.owner_id=? OR e.assignee_id=?)", staffId, staffId))
        {
            if (!byManager(epic.created_by)) continue;
            if (!parent.isNull && parent.get == epic.id) return Nullable!Ticket(epic);
            if (db.all("SELECT created_by FROM items WHERE owner_type='ticket' AND owner_id=? AND sub_ticket_id=?", epic.id, ticketId)
                    .any!(i => i["created_by"].type == Json.Type.int_ && byManager(StaffId(i["created_by"].get!long))))
                return Nullable!Ticket(epic);
        }
        return Nullable!Ticket.init;
    }

    package struct Named
    {
        string handle, name;
    }

    // A free handle and a display name for a new worker: after its ticket (coder-t20, then coder-t20-2), else numbered. Nobody is ever renamed.
    package Named nameFor(const Position pool, TicketId ticket)
    {
        if (ticket)
        {
            const t = company.tickets.get(ticket);
            const base = pool.slug ~ "-t" ~ ticket.to!string;
            long k = 1;
            string handle() => k == 1 ? base : base ~ "-" ~ k.to!string;
            while (company.org.handleTaken(handle())) k++;
            return Named(handle(), pool.title ~ " · T-" ~ ticket.to!string ~ " " ~ shortLabel(t.title, t.label) ~ (k > 1 ? " (#" ~ k.to!string ~ ")" : ""));
        }
        long n = db.get("SELECT COUNT(*) n FROM seats WHERE position_id=?", pool.id)["n"].get!long + 1;
        while (company.org.handleTaken(pool.slug ~ "-" ~ n.to!string)) n++;
        return Named(pool.slug ~ "-" ~ n.to!string, pool.title ~ " #" ~ n.to!string);
    }

    /**
     * Bring a retired worker back to its last pool because someone turned to it: a message, an assignment, a
     * review. Within the hold its last session goes on where it stopped, in the same home with what it knew;
     * later it starts afresh. Someone retired by a manager, or whose pool is gone, stays retired. Returns the
     * session that continues, if one does.
     */
    Nullable!Session revive(const Staff s, string reason, TicketId ticket = TicketId.init, ConversationId[] conversations = null, bool queue = true, string post = null,
        StaffId actor = StaffId.init)
    {
        Nullable!Session warm;
        if (s.status != StaffStatus.retired || s.kind != StaffKind.agent || !s.admin_retired_at.isNull) return warm;
        const role = company.tickets.lastWorkerPosition(s.id);
        if (role.isNull || !role.get.deleted_at.isNull) return warm;
        const last = db.one!Session("SELECT * FROM sessions WHERE staff_id=? ORDER BY id DESC LIMIT 1", s.id);
        if (!last.isNull && last.get.position_id == Nullable!PositionId(role.get.id) && continuable(last.get)) warm = last;
        db.run("UPDATE staff SET status='active' WHERE id=?", s.id);
        company.org.seat(s.id, role.get.slug);
        if (!warm.isNull)
        {
            // Its threads now wait for the next retirement; a fresh start leaves the old sessions' archives due.
            keepThreads(warm.get.id);
            db.run("UPDATE sessions SET status='idle', ended_at=NULL, end_requested=0, error=NULL, ticket_id=COALESCE(?, ticket_id), updated_at=? WHERE id=?",
                ticket ? Nullable!TicketId(ticket) : Nullable!TicketId.init, now(), warm.get.id);
        }
        if (queue)
        {
            const earlier = !warm.isNull ? "This continues your previous session S-" ~ warm.get.id.to!string ~ ": your home and context are as you left them. "
                : !last.isNull ? "Earlier session: S-" ~ last.get.id.to!string ~ ". Read its record if needed; its home and native session have ended. " : "";
            const followup = ticket ? "Read T-" ~ ticket.to!string ~ " with ticket_get and reassess the issue in light of the follow-up assignment."
                : post.length ? "Read the new message with conv_read " ~ post ~ " (add before to see what led up to it) and answer it."
                : "Read " ~ conversations.map!(c => "C-" ~ c.to!string).join(", ") ~ " with conv_read and a limit, and answer the new message.";
            const prompt = !company.kb.startupGuidance().isNull
                ? entry(Entry.revival, ["task.reason": reason, "role.title": role.get.title, "task.earlierSession": earlier, "task.followup": followup])
                : "You have been revived for " ~ reason ~ ". Your role is " ~ role.get.title ~ ". " ~ earlier ~ followup;
            company.sessions.queue(s.id, prompt, Queue(ticket: ticket, position: role.get.slug, conversations: conversations, wake: [WakeCause.revival]));
        }
        Emit event = {type: "staff.revived", entity: company.refer(s.id), actor: actor,
            summary: "@" ~ s.handle ~ " is back for " ~ reason ~ (warm.isNull ? "" : ", continuing S-" ~ warm.get.id.to!string)};
        if (!warm.isNull) event.payload = Json(["continued": Json("S-" ~ warm.get.id.to!string)]);
        company.events.emit(event);
        return warm;
    }

    /**
     * Whether a revival may still go on in this ended session: the newest session of a plainly retired agent,
     * neither retired by a manager nor deleted, that ended normally with a native session and a home still
     * on record, within the hold.
     */
    bool held(const Session x, SysTime at = Clock.currTime(UTC()))
    {
        if (x.status != SessionStatus.done || !x.sdk_session_id.get("").length || !x.home_dir.get("").length || !x.home_removed_at.isNull || x.import_ancestor || x.import_pending)
            return false;
        const ended = parseTime(x.ended_at.get(""));
        if (ended.isNull || at - ended.get >= REVIVAL_HOLD) return false;
        auto who = db.one!Staff("SELECT * FROM staff WHERE id=?", x.staff_id);
        if (who.isNull || who.get.kind != StaffKind.agent || who.get.status != StaffStatus.retired || !who.get.admin_retired_at.isNull || !who.get.deleted_at.isNull) return false;
        return !db.get("SELECT 1 FROM sessions WHERE staff_id=? AND id>?", x.staff_id, x.id).found;
    }

    // Whether this ended session can be continued rather than replaced: still held, its home on disk, nothing pending on it, and
    // its account still there, enabled and pointing to the store its last turn ran in. A thread already archived is not continued.
    private bool continuable(const Session x)
    {
        import std.file : exists;

        if (!held(x) || !exists(x.home_dir.get)) return false;
        const change = switchState(x);
        foreach (key; ["pending", "seed", "handover", "live_handover"])
            if (set(change[key])) return false;
        Nullable!Account account;
        if (!x.account_id.isNull) account = db.one!Account("SELECT * FROM accounts WHERE id=?", x.account_id.get);
        if (account.isNull || account.get.disabled || !x.native_profile.get("").length || nativeProfile(account.get) != x.native_profile.get) return false;
        return x.runtime.get("") != "codex"
            || !db.get("SELECT 1 FROM native_threads WHERE thread_id=? AND profile=? AND archive IN ('archived','missing')", x.sdk_session_id, x.native_profile).found;
    }

    /// What retiring a worker did.
    struct Retired
    {
        string retired;
        Nullable!string closed_session;
        @embedNullable Nullable!bool already_retired;
        @embedNullable Nullable!(string[]) withdrawn; /// the requests they had asked
    }

    /**
     * Retire a worker for good. Nothing revives them afterwards and they take no seat. Refused, before anything
     * is written, while they are working, have a turn queued or word waiting for them, or still hold open work,
     * so that nothing addressed to them is dropped unseen. An idle session is closed and its home kept. Their
     * handle, seats, sessions, tickets and conversations stay as history.
     */
    Retired retire(StaffId by, string handle)
    {
        return db.tx({
            const me = company.org.staff(by), who = company.org.staff(handle);
            if (who.kind != StaffKind.agent) fail("@" ~ who.handle ~ " is a human; only agents can be retired here.");
            if (who.id == me.id) fail("You cannot retire yourself. Use session_end, or ask your manager.");
            if (me.kind != StaffKind.human && !company.org.managersOf(who).any!(m => m.id == me.id)) fail("Only a human or @" ~ who.handle ~ "'s manager can retire them.");
            if (!who.admin_retired_at.isNull)
            {
                company.org.archiveThreads(who.id); // retiring again retries archives that failed
                return Retired("@" ~ who.handle, Nullable!string.init, Nullable!bool(true));
            }
            return retireChecked(me, who, false);
        });
    }

    // Retire for good, for the menu's retire or as the first step of a delete. Every refusal comes before the first write.
    package Retired retireChecked(const Staff me, const Staff who, bool deleting)
    {
        const act = deleting ? "delete" : "retire", Act = deleting ? "Delete" : "Retire", acting = deleting ? "deleting" : "retiring";
        const at = "@" ~ who.handle;
        foreach (standing; company.org.seatsOf(who.id).filter!(p => p.kind != PositionKind.worker))
            fail(at ~ " holds the standing role " ~ standing.slug ~ ". End that seat first; " ~ Act ~ " is for temporary workers.");

        auto ticket = db.get(`SELECT t.id, CASE WHEN t.assignee_id=? THEN 'assigned to' WHEN t.owner_id=? THEN 'the owner of' ELSE 'the reviewer on' END how
            FROM tickets t WHERE t.status NOT IN ('done','cancelled') AND (t.assignee_id=? OR t.owner_id=? OR EXISTS (SELECT 1 FROM items i
              WHERE i.owner_type='ticket' AND i.owner_id=t.id AND i.reviewer_id=? AND i.state='open')) ORDER BY t.id`, who.id, who.id, who.id, who.id, who.id);
        if (ticket.found)
            fail(at ~ " is " ~ ticket["how"].get!string ~ " open ticket T-" ~ ticket["id"].get!long.to!string ~ ". Reassign it or close it before " ~ acting ~ " them.");
        // The requests they asked are withdrawn below. One that waits on their answer still needs someone to decide it.
        auto request = db.get("SELECT id FROM requests WHERE status='open' AND to_id=? ORDER BY id", who.id);
        if (request.found) fail(at ~ " has open request D-" ~ request["id"].get!long.to!string ~ " waiting on their answer. Answer or withdraw it before " ~ acting ~ " them.");
        auto project = db.get("SELECT slug FROM projects WHERE lead_id=?", who.id);
        if (project.found) fail(at ~ " leads project P:" ~ project["slug"].get!string ~ ". Give it a new lead before " ~ acting ~ " them.");
        foreach (report; company.org.reportsOf(who))
            fail("@" ~ report.handle ~ " reports to " ~ at ~ ". Give them another manager" ~ (report.manager_id.isNull ? " or reporting line" : "") ~ " before " ~ acting ~ " " ~ at ~ ".");

        const sessions = db.list!Session("SELECT * FROM sessions WHERE staff_id=? AND status IN ('idle','queued','running')", who.id);
        foreach (x; sessions)
        {
            const name = "S-" ~ x.id.to!string;
            if (x.status == SessionStatus.running) fail(at ~ " is working in " ~ name ~ ". Wait for the turn to finish, or pause them, then " ~ act ~ ".");
            if (!company.sessions.quiescent(x)) fail(name ~ " has a queued turn for " ~ at ~ ". Let it run, then " ~ act ~ " them.");
        }
        if (db.get("SELECT 1 FROM notices WHERE staff_id=? AND delivered_at IS NULL AND claimed_session IS NOT NULL", who.id).found)
            fail("A delivery to " ~ at ~ " is in progress. Try again once it has been delivered.");
        // Whatever would wake them is something someone expects them to act on: it is delivered or dealt with first.
        if (db.get("SELECT 1 FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND n.delivered_at IS NULL AND e.type<>? AND NOT "
                ~ awarenessNoticeSql(QUIET_TYPES), who.id, BROADCAST_TYPE).found)
            fail(who.status == StaffStatus.paused ? at ~ " is paused with notices waiting for them. Resume them so the notices are delivered, then " ~ act ~ "."
                    : at ~ " has notices waiting to be delivered. Try again once they have been delivered.");

        const when = now();
        const withdrawn = company.requests.withdrawAllOf(who, me.id);
        foreach (x; sessions) company.sessions.close(x.id, null, me.id);
        company.org.retire(who.id);
        db.run("UPDATE staff SET admin_retired_at=? WHERE id=?", when, who.id);
        // What only informs them would otherwise wait for ever for someone who cannot come back.
        db.run("UPDATE notices SET delivered_at=?, read_at=COALESCE(read_at,?), broadcast_pending=0 WHERE staff_id=? AND delivered_at IS NULL", when, when, who.id);
        db.run("DELETE FROM subscriptions WHERE staff_id=?", who.id);
        const closed = sessions.length ? "S-" ~ sessions[0].id.to!string : null;
        Emit event = {type: "staff.retired", entity: company.refer(who.id), actor: me.id, notify: company.org.managersOf(who).map!(m => m.id).array,
            summary: "@" ~ me.handle ~ " retired " ~ at ~ (closed.length ? " and closed " ~ closed : "") ~ (withdrawn.length ? ", withdrawing " ~ withdrawn.join(", ") : "")
                ~ ". They will not be revived automatically."};
        if (withdrawn.length) event.payload = Json(["withdrawn": Json(withdrawn.map!(w => Json(w)).array)]);
        company.events.emit(event);
        Retired done = {retired: at, closed_session: closed.length ? Nullable!string(closed) : Nullable!string.init};
        if (withdrawn.length) done.withdrawn = cast(string[]) withdrawn;
        return done;
    }

    // Whether a part of a session's stored state holds something.
    private static bool set(Json part)
    {
        return part.type != Json.Type.undefined && part.type != Json.Type.null_ && !(part.type == Json.Type.bool_ && !part.get!bool)
            && !(part.type == Json.Type.string && !part.get!string.length);
    }

    /// What restoring a worker did.
    struct Restored
    {
        string restored, position;
        Nullable!string continued_session;
    }

    /**
     * Put a retired worker back in its last pool: the undo of either kind of retirement. The same person, handle
     * and history; no turn is started. A session that can still be continued reopens idle, and otherwise the
     * next message or assignment starts one. What retirement took away, subscriptions and withdrawn requests,
     * stays away.
     */
    Restored restore(StaffId by, string handle)
    {
        import std.regex : ctRegex, replaceFirst;
        import std.string : toLower;

        return db.tx({
            const me = company.org.staff(by);
            const name = handle.replaceFirst(ctRegex!`^@`, "").toLower;
            if (db.get("SELECT 1 FROM reserved_handles WHERE handle=?", name).found) fail("@" ~ name ~ " was deleted and cannot be restored.");
            const who = company.org.staff(name);
            const at = "@" ~ who.handle;
            if (who.kind != StaffKind.agent) fail(at ~ " is a human; only agents can be restored.");
            if (who.status != StaffStatus.retired) fail(at ~ " is not retired.");
            // Retirement ended their seats, so who manages them is read from the seat they last held.
            const role = company.tickets.lastWorkerPosition(who.id);
            const managers = !who.manager_id.isNull ? [company.org.staff(who.manager_id.get)] : role.isNull ? null : company.org.managersAbove(who.id, [role.get]);
            if (me.kind != StaffKind.human && !managers.any!(m => m.id == me.id)) fail("Only a human or " ~ at ~ "'s manager can restore them.");
            if (role.isNull) fail(at ~ " never held a worker pool seat, so there is no pool to restore them to.");
            if (!role.get.deleted_at.isNull) fail(at ~ "'s pool " ~ role.get.slug ~ " was deleted, so they cannot be restored.");
            auto handover = db.get(`SELECT json_extract(switch_json,'$.live_handover.to') "to" FROM sessions
                WHERE staff_id=? AND json_extract(switch_json,'$.live_handover.completed_at') IS NOT NULL ORDER BY id DESC LIMIT 1`, who.id);
            if (handover.found)
                fail(at ~ " handed their work over" ~ (handover["to"].type == Json.Type.int_ ? " to @" ~ company.org.staff(StaffId(handover["to"].get!long)).handle : "")
                        ~ " and cannot be restored.");

            db.run("UPDATE staff SET admin_retired_at=NULL WHERE id=?", who.id);
            const warm = revive(company.org.staff(who.id), "restore by @" ~ me.handle, TicketId.init, null, false, null, by);
            if (company.org.staff(who.id).status != StaffStatus.active) fail(at ~ " could not be restored.");
            return Restored(at, role.get.slug, warm.isNull ? Nullable!string.init : Nullable!string("S-" ~ warm.get.id.to!string));
        });
    }

    /// A session that a revival continues keeps its threads until the worker retires again.
    private void keepThreads(SessionId session)
    {
        db.run("UPDATE native_threads SET archive=NULL, generation=generation+1, next_at=NULL, error=NULL WHERE session_id=? AND archive='pending'", session);
    }
}

unittest
{
    import core.time : hours;
    import std.algorithm : canFind, startsWith;
    import std.exception : collectExceptionMsg;
    import std.file : mkdirRecurse, rmdirRecurse, tempDir;
    import std.path : buildPath;

    import headcount.agent : AccountKind, Model, UsageReading, UsageWindow, WEEK_MS;
    import headcount.company : testCompany, testPosition;
    import headcount.company.accounts : AccountSpec;
    import headcount.company.tickets : CreateTicket;

    auto company = testCompany();
    scope (exit) company.close();
    company.accounts.hostAccount = "";
    const root = buildPath(tempDir, "headcount-workers-test");
    mkdirRecurse(buildPath(root, "profile"));
    mkdirRecurse(buildPath(root, "home"));
    scope (exit) rmdirRecurse(root);
    AccountSpec spec = {name: "main", provider: "claude", kind: AccountKind.profile, value: buildPath(root, "profile")};
    const account = company.accounts.define(spec);
    const at = Clock.currTime(UTC());
    UsageReading seen;
    seen.ok = true;
    seen.checked_at = at.timestamp;
    seen.models = [Model("claude-opus-5-5")];
    seen.windows = [UsageWindow(Nullable!string("claude:seven_day"), Nullable!long(WEEK_MS), "Weekly", Nullable!double(20), Nullable!string((at + 1.hours).timestamp))];
    company.accounts.setUsage(account.id, seen);

    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "lead", "Lead", PositionId.init, "standing");
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const lea = company.org.hire(Hire(handle: "lea", kind: StaffKind.agent, position: "lead", manager: "manu")).id;
    const epic = company.tickets.create(CreateTicket(by: manu, title: "The store", kind: Nullable!TicketKind(TicketKind.epic), assignee: "lea"));
    const task = company.tickets.create(CreateTicket(by: manu, title: "Write the store", parent: epic));
    const stray = company.tickets.create(CreateTicket(by: manu, title: "Something else"));

    // A manager spawns for a ticket: the worker is named for it, reports to them, is assigned, and has a session queued.
    const made = company.workers.spawn(Spawn(by: manu, position: "coder", ticket: task, brief: "Mind the locks."));
    const worker = company.org.staff("coder-t" ~ task.to!string);
    assert(made.worker == "@" ~ worker.handle && made.ticket.get == "T-" ~ task.to!string && !made.selection.isNull && made.selection.get["account"] == "main");
    assert(worker.name == "Coder · T-" ~ task.to!string ~ " Write the store" && worker.manager_id.get == manu && company.tickets.get(task).assignee_id.get == worker.id);
    auto session = company.sessions.active(worker.id).get;
    assert(session.prompt.get.startsWith("You have been assigned ticket T-" ~ task.to!string ~ ".") && session.prompt.get.canFind("Mind the locks.") && session.ticket_id.get == task);
    assert(company.workers.spawn(Spawn(by: manu, position: "coder", ticket: task)).worker == "@" ~ worker.handle ~ "-2");
    assert(company.workers.spawn(Spawn(by: manu, position: "coder", brief: "Count rows.")).worker.startsWith("@coder-"));

    // An epic's lead spawns for its tickets only; nobody spawns into a standing role or with nothing to do.
    assert(company.workers.spawn(Spawn(by: lea, position: "coder", ticket: task)).worker == "@" ~ worker.handle ~ "-3");
    assert(collectExceptionMsg(company.workers.spawn(Spawn(by: lea, position: "coder", ticket: stray))).startsWith("You may spawn workers only for sub-tickets of an epic you own"));
    assert(collectExceptionMsg(company.workers.spawn(Spawn(by: lea, position: "coder", brief: "x"))) == "Your position is not allowed to spawn workers. Ask your manager.");
    assert(collectExceptionMsg(company.workers.spawn(Spawn(by: manu, position: "lead", brief: "x"))) == "lead is a standing position, not a worker pool. Worker pools: coder");
    assert(collectExceptionMsg(company.workers.spawn(Spawn(by: manu, position: "coder"))) == "Give the worker a ticket_id, a brief, or both");

    // Retired soon after a normal end, the worker comes back into the same session; the event says so.
    company.db.run("UPDATE sessions SET status='done', prompt=NULL, sdk_session_id='native-1', home_dir=?, native_profile=?, ended_at=? WHERE id=?", buildPath(root, "home"),
        nativeProfile(account), at.timestamp, session.id);
    company.org.retire(worker.id);
    assert(company.workers.held(company.sessions.get(session.id)) && !company.workers.held(company.sessions.get(session.id), at + 2.hours));
    auto warm = company.workers.revive(company.org.staff(worker.id), "a message in C-9#4", TicketId.init, [ConversationId(9)], true, "C-9#4");
    session = company.sessions.get(session.id);
    assert(warm.get.id == session.id && session.status == SessionStatus.queued && session.ended_at.isNull && session.prompt_wake == `["revival"]` && session.prompt_convs == "[9]");
    assert(session.prompt.get == "You have been revived for a message in C-9#4. Your role is Coder. This continues your previous session S-" ~ session.id.to!string
            ~ ": your home and context are as you left them. Read the new message with conv_read C-9#4 (add before to see what led up to it) and answer it.");
    assert(company.org.staff(worker.id).status == StaffStatus.active && company.org.seatsOf(worker.id).length == 1);
    assert(company.db.get("SELECT summary FROM events WHERE type='staff.revived' ORDER BY id DESC LIMIT 1")["summary"] == "@" ~ worker.handle ~ " is back for a message in C-9#4, continuing S-"
            ~ session.id.to!string);

    // After the hold it starts afresh, told where its earlier session is. One a manager retired stays retired.
    company.db.run("UPDATE sessions SET status='done', prompt=NULL, ended_at=? WHERE id=?", (at - 2.hours).timestamp, session.id);
    company.org.retire(worker.id);
    assert(company.workers.revive(company.org.staff(worker.id), "assignment to T-" ~ task.to!string, task).isNull);
    const fresh = company.sessions.active(worker.id).get;
    assert(fresh.id != session.id && fresh.prompt.get.canFind("Earlier session: S-" ~ session.id.to!string ~ ".") && fresh.prompt.get.canFind("reassess the issue in light of the follow-up assignment"));
    company.db.run("UPDATE sessions SET status='done', prompt=NULL WHERE id=?", fresh.id);
    company.org.retire(worker.id);
    company.db.run("UPDATE staff SET admin_retired_at=? WHERE id=?", now(), worker.id);
    company.workers.revive(company.org.staff(worker.id), "a message", TicketId.init, [ConversationId(9)]);
    assert(company.org.staff(worker.id).status == StaffStatus.retired);

    // Retiring for good: refused while they hold a ticket, then done; nothing brings them back but a restore.
    const spare = company.org.staff(company.workers.spawn(Spawn(by: manu, position: "coder", ticket: stray)).worker);
    assert(collectExceptionMsg(company.workers.retire(lea, spare.handle)) == "Only a human or @" ~ spare.handle ~ "'s manager can retire them.");
    assert(collectExceptionMsg(company.workers.retire(manu, spare.handle)) == "@" ~ spare.handle ~ " is assigned to open ticket T-" ~ stray.to!string
            ~ ". Reassign it or close it before retiring them.");
    company.db.run("UPDATE tickets SET assignee_id=NULL WHERE id=?", stray);
    assert(collectExceptionMsg(company.workers.retire(manu, spare.handle)).canFind("has a queued turn for @" ~ spare.handle ~ ". Let it run, then retire them."));
    const idle = company.sessions.active(spare.id).get.id;
    company.db.run("UPDATE sessions SET status='idle', prompt=NULL, prompt_convs='[]' WHERE id=?", idle);
    company.db.run("UPDATE notices SET delivered_at=? WHERE staff_id=?", now(), spare.id);
    const gone = company.workers.retire(manu, spare.handle);
    assert(gone.retired == "@" ~ spare.handle && gone.closed_session.get == "S-" ~ idle.to!string && gone.already_retired.isNull && gone.withdrawn.isNull);
    assert(company.org.staff(spare.id).status == StaffStatus.retired && !company.org.staff(spare.id).admin_retired_at.isNull && company.sessions.get(idle).status == SessionStatus.done);
    assert(company.db.get("SELECT summary FROM events WHERE type='staff.retired' ORDER BY id DESC LIMIT 1")["summary"] == "@manu retired @" ~ spare.handle ~ " and closed S-"
            ~ idle.to!string ~ ". They will not be revived automatically.");
    assert(company.workers.retire(manu, spare.handle).already_retired.get && collectExceptionMsg(company.workers.retire(manu, "manu")) == "@manu is a human; only agents can be retired here.");
    assert(collectExceptionMsg(company.workers.restore(lea, spare.handle)) == "Only a human or @" ~ spare.handle ~ "'s manager can restore them.");
    const back = company.workers.restore(manu, spare.handle);
    assert(back.restored == "@" ~ spare.handle && back.position == "coder" && back.continued_session.isNull && company.sessions.active(spare.id).isNull);
    assert(company.org.staff(spare.id).status == StaffStatus.active && company.org.staff(spare.id).admin_retired_at.isNull);
    assert(collectExceptionMsg(company.workers.restore(manu, spare.handle)) == "@" ~ spare.handle ~ " is not retired.");

    // Removing a role: a standing one must be vacant, a pool goes with exactly the workers named, and a second removal says so.
    assert(collectExceptionMsg(company.roles.remove(manu, "lead")) == "Current occupants of lead differ from the expected list: @lea.");
    assert(collectExceptionMsg(company.roles.remove(manu, "lead", ["@lea"])) == "End all standing role seats before removing the role.");
    assert(collectExceptionMsg(company.roles.remove(lea, "lead")) == "Your position does not carry management rights for this. Ask your manager.");
    testPosition(company, "temp", "Temp", PositionId.init, "worker");
    const tmp = company.org.hire(Hire(handle: "tmp", kind: StaffKind.agent, position: "temp"));
    auto removed = company.roles.remove(manu, "temp", ["tmp"]);
    assert(!removed.already_deleted && removed.retired == ["@tmp"] && !removed.closed_sessions.length && !company.org.staff(tmp.id).admin_retired_at.isNull);
    assert(company.roles.remove(manu, "temp").already_deleted && collectExceptionMsg(company.org.position("temp")) == "No such position: temp");
    assert(collectExceptionMsg(company.workers.restore(manu, "tmp")) == "@tmp's pool temp was deleted, so they cannot be restored.");
}

/// The organisation: roles, the people in them, and who answers to whom.
module headcount.company.org;

import std.algorithm : any, filter, map, startsWith;
import std.array : array, join, replicate;
import std.conv : to;
import std.regex : ctRegex, matchFirst, replaceFirst;
import std.string : strip, toLower;
import std.typecons : Nullable;

import headcount.db : DB, found, now;
import headcount.company : Company, notPorted;
import headcount.company.events : Emit;
import headcount.company.types;

/// Who to hire and where to put them.
struct Hire
{
    string handle;
    string name; /// defaults to the handle
    StaffKind kind;
    string position; /// role slug to seat them in, if any
    string persona;
    string manager; /// handle of an explicit manager, if any
    StaffId by; /// acting staff ID, zero for none
    string account, model, effort; /// agents only: an explicit pair, given together or not at all
}

final class Org
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    // ── roles ──

    Position position(PositionId id)
    {
        auto p = db.one!Position("SELECT * FROM positions WHERE id=?", id);
        return p.isNull ? fail("No such position: " ~ id.to!string) : p.get;
    }

    /// ditto
    Position position(string slug)
    {
        auto p = db.one!Position("SELECT * FROM positions WHERE slug=? AND deleted_at IS NULL", slug);
        return p.isNull ? fail("No such position: " ~ slug) : p.get;
    }

    Position[] positions()
    {
        return db.list!Position("SELECT * FROM positions WHERE deleted_at IS NULL ORDER BY id");
    }

    // ── people ──

    Staff staff(StaffId id)
    {
        auto s = db.one!Staff("SELECT * FROM staff WHERE id=?", id);
        return s.isNull ? fail("No such staff member: " ~ id.to!string) : s.get;
    }

    /// A deleted worker is never found by handle: it exists only as the tombstone its ID points at.
    Staff staff(string handle)
    {
        auto s = db.one!Staff("SELECT * FROM staff WHERE handle=? AND deleted_at IS NULL", handle.replaceFirst(ctRegex!`^@`, "").toLower);
        return s.isNull ? fail("No such staff member: " ~ handle) : s.get;
    }

    /// Everyone on staff. Paused staff are still staff.
    Staff[] staffList(bool includeRetired = false)
    {
        return db.list!Staff("SELECT * FROM staff WHERE deleted_at IS NULL " ~ (includeRetired ? "" : "AND status<>'retired'") ~ " ORDER BY id");
    }

    /// "@handle" of a staff ID, or null when there is none.
    string handleOf(Nullable!StaffId id)
    {
        return id.get(StaffId.init) ? "@" ~ staff(id.get).handle : null;
    }

    /// A line for each retired person a text mentions, so that whoever wrote it knows nobody will answer. Empty when it mentions none.
    string retiredMentions(string text)
    {
        import std.algorithm : canFind;
        import std.array : join;
        import std.regex : ctRegex, matchAll;

        string[] seen, lines;
        foreach (m; text.matchAll(ctRegex!`@([a-z0-9][a-z0-9_-]*)`))
        {
            const handle = m[1].idup;
            if (seen.canFind(handle)) continue;
            seen ~= handle;
            auto who = db.get("SELECT status FROM staff WHERE handle=? AND deleted_at IS NULL", handle);
            if (who.found && who["status"].get!string == "retired") lines ~= "@" ~ handle ~ " is retired; ask a manager to reassign or revive.";
        }
        return lines.join(" ");
    }

    /// The people who answer for the company: its active humans.
    StaffId[] directors()
    {
        return db.all("SELECT id FROM staff WHERE kind='human' AND status='active' ORDER BY id").map!(s => StaffId(s["id"].get!long)).array;
    }

    /// In use by someone, or once used by a deleted worker: never reissued, so old @handle text never points at someone new.
    bool handleTaken(string handle)
    {
        return db.get("SELECT 1 FROM staff WHERE handle=? UNION ALL SELECT 1 FROM reserved_handles WHERE handle=?", handle, handle).found;
    }

    /**
     * Add a staff member and seat them. An agent may be given an account and model, as one explicit pair or not at
     * all, with an effort for that pair. A rejected hire leaves no staff, seat or event behind.
     */
    Staff hire(Hire p)
    {
        return db.tx({
            const handle = p.handle.replaceFirst(ctRegex!`^@`, "").toLower;
            if (handle.matchFirst(ctRegex!`^[a-z0-9][a-z0-9_-]*$`).empty) fail("Handle must be lowercase letters, digits, - or _");
            if (handle.startsWith(DELETED_HANDLE_PREFIX)) fail("Handles starting with " ~ DELETED_HANDLE_PREFIX ~ " are reserved for deleted workers");
            if (handleTaken(handle)) fail("Handle @" ~ handle ~ " is taken");
            const account = p.account.strip, model = p.model.strip;
            if ((account.length || model.length || p.effort.length) && p.kind != StaffKind.agent)
                fail("Only an agent can be hired with an account, model or effort.");
            if (!account.length != !model.length) fail("Give both an account and a model, or neither for automatic selection.");
            if (p.effort.length && !account.length) fail("Effort needs an account and model to apply to.");
            if (account.length) notPorted("hiring with an explicit account and model");

            const id = StaffId(db.insert("INSERT INTO staff (handle,name,kind,manager_id,persona,created_at) VALUES (?,?,?,?,?,?)", handle,
                p.name.length ? p.name : handle, p.kind, p.manager.length ? Nullable!StaffId(staff(p.manager).id) : Nullable!StaffId.init,
                p.persona.length ? Nullable!string(p.persona) : Nullable!string.init, now()));
            if (p.position.length) seat(id, p.position);
            company.events.emit(Emit(type: "staff.hired", entity: company.refer(id), actor: p.by,
                summary: "@" ~ handle ~ " joined" ~ (p.position.length ? " as " ~ position(p.position).title : "")));
            return staff(id);
        });
    }

    /// Retire a staff member. Their seats end and their managed worktrees are queued for removal; conversations and history stay, as retirement can be undone.
    void retire(StaffId staffId)
    {
        db.run("UPDATE staff SET status='retired' WHERE id=?", staffId);
        // The host removes a worktree only when it is clean; uncommitted work and unpublished branches stay.
        db.run(`INSERT INTO managed_worktree_ops (op,staff_id,session_id,project_id,ticket_id,account_id,repo_id,worktree_id,branch,cleanup,delete_branch,created_at)
            SELECT 'remove',w.staff_id,w.session_id,w.project_id,w.ticket_id,w.account_id,w.repo_id,w.id,w.branch,1,1,? FROM managed_worktrees w
            WHERE w.staff_id=? AND w.removed_at IS NULL AND NOT EXISTS (SELECT 1 FROM managed_worktree_ops o
              WHERE o.worktree_id=w.id AND o.op='remove' AND o.state='pending')`, now(), staffId);
        db.run("UPDATE seats SET until=? WHERE staff_id=? AND (until IS NULL OR until>?)", now(), staffId, now());
    }

    // ── seats ──

    /**
     * Put a staff member in a role, optionally until a given time, such as a human covering for a day.
     * A null `until` leaves an existing seat's end alone; an empty one makes it open-ended.
     */
    Position seat(StaffId staffId, string role, Nullable!string until = Nullable!string.init, string note = null)
    {
        return db.tx({
            const pos = position(role), member = staff(staffId);
            if (!member.admin_retired_at.isNull) fail("@" ~ member.handle ~ " was administratively retired and cannot take a seat.");
            const end = until.get("").length ? until : Nullable!string.init;
            if (!seatsOf(staffId).any!(p => p.id == pos.id))
                db.run("INSERT INTO seats (staff_id,position_id,since,until,note) VALUES (?,?,?,?,?)", staffId, pos.id, now(), end,
                    note.length ? Nullable!string(note) : Nullable!string.init);
            else if (!until.isNull)
                db.run("UPDATE seats SET until=? WHERE staff_id=? AND position_id=? AND (until IS NULL OR until>?)", end, staffId, pos.id, now());
            return pos;
        });
    }

    void unseat(StaffId staffId, string role)
    {
        db.run("UPDATE seats SET until=? WHERE staff_id=? AND position_id=? AND (until IS NULL OR until>?)", now(), staffId, position(role).id, now());
    }

    /// The roles a staff member sits in now, oldest seat first.
    Position[] seatsOf(StaffId staffId)
    {
        return db.list!Position("SELECT p.* FROM positions p JOIN seats s ON s.position_id=p.id WHERE s.staff_id=? AND (s.until IS NULL OR s.until>?) ORDER BY s.id",
            staffId, now());
    }

    /// Who sits in a role now.
    Staff[] occupants(PositionId positionId)
    {
        return db.list!Staff("SELECT st.* FROM staff st JOIN seats s ON s.staff_id=st.id WHERE s.position_id=? AND (s.until IS NULL OR s.until>?) AND st.status<>'retired' ORDER BY s.id",
            positionId, now());
    }

    // ── authority ──

    /// Humans manage, and so does anyone seated in a managing role.
    bool canManage(const Staff s)
    {
        return s.kind == StaffKind.human || seatsOf(s.id).any!(p => p.can_manage);
    }

    /// Shell access can grant the host's OS privileges, so it takes a human in a managing role.
    bool canManageCodexSandbox(const Staff s)
    {
        return s.kind == StaffKind.human && seatsOf(s.id).any!(p => p.can_manage);
    }

    /// Who this person answers to: an explicit manager, else whoever sits in the nearest occupied role above each of theirs.
    Staff[] managersOf(const Staff s)
    {
        if (s.manager_id.get(StaffId.init)) return [staff(s.manager_id.get)];
        Staff[] managers;
        foreach (seat; seatsOf(s.id))
        {
            auto pos = seat;
            // Walk up past vacant roles; the hop limit guards against a reporting loop.
            for (int hops = 0; pos.reports_to.get(PositionId.init) && hops < 20; hops++)
            {
                auto above = occupants(pos.reports_to.get).filter!(o => o.id != s.id).array;
                if (above.length)
                {
                    foreach (o; above)
                        if (!managers.any!(m => m.id == o.id)) managers ~= o;
                    break;
                }
                pos = position(pos.reports_to.get);
            }
        }
        return managers;
    }

    Staff[] reportsOf(const Staff s)
    {
        return staffList().filter!(o => o.id != s.id && managersOf(o).any!(m => m.id == s.id)).array;
    }

    /// The first human up this person's reporting line; failing that, any other active human.
    Nullable!Staff nearestHuman(const Staff s)
    {
        bool[StaffId] seen = [s.id: true];
        auto frontier = managersOf(s);
        while (frontier.length)
        {
            foreach (m; frontier)
                if (m.kind == StaffKind.human) return Nullable!Staff(m);
            Staff[] next;
            foreach (m; frontier)
                if (m.id !in seen)
                {
                    seen[m.id] = true;
                    next ~= managersOf(m);
                }
            frontier = next.filter!(m => m.id !in seen).array;
        }
        return db.one!Staff("SELECT * FROM staff WHERE kind='human' AND status='active' AND id<>? ORDER BY id LIMIT 1", s.id);
    }

    /// The reporting tree as an indented list: each role, who is in it, and what a worker pool may run on.
    string chart()
    {
        const all = positions();
        string[] lines;
        void walk(Nullable!PositionId parent, int depth)
        {
            foreach (p; all.filter!(x => x.reports_to == parent))
            {
                const who = occupants(p.id).map!(s => "@" ~ s.handle ~ (s.kind == StaffKind.human ? " (human)" : "")).array;
                const models = p.workerModels ~ p.workerPairs.map!(pair => pair.account ~ " - " ~ pair.model).array;
                string[] details;
                if (p.kind == PositionKind.worker) details ~= "worker pool";
                if (models.length) details ~= "suitable models " ~ models.join(", ");
                lines ~= "  ".replicate(depth) ~ "- " ~ p.title ~ " @[" ~ p.slug ~ "]" ~ (details.length ? " (" ~ details.join(" · ") ~ ")" : "")
                    ~ ": " ~ (who.length ? who.join(", ") : "vacant");
                walk(Nullable!PositionId(p.id), depth + 1);
            }
        }

        walk(Nullable!PositionId.init, 0);
        return lines.length ? lines.join("\n") : "(no positions defined)";
    }
}

unittest
{
    import std.algorithm : map;
    import std.array : array;
    import std.exception : collectExceptionMsg;
    import std.typecons : Nullable;

    import vibe.data.json : Json;

    import headcount.company : Company, testCompany, testPosition, DELETED_HANDLE_PREFIX;

    auto company = testCompany();
    scope (exit) company.db.close();
    assert(company.org.chart() == "(no positions defined)");
    auto director = company.testPosition("director", "Director", PositionId.init, "standing", true);
    auto lead = company.testPosition("lead", "Lead", director);
    auto coder = company.testPosition("coder", "Coder", lead, "worker");
    company.db.run(`UPDATE positions SET worker_models='["m1"]', worker_model_pairs='[{"account_id":1,"account":"claude","model":"m2"}]' WHERE id=?`, coder);

    auto manu = company.org.hire(Hire(handle: "@Manu", kind: StaffKind.human, position: "director"));
    assert(manu.handle == "manu" && manu.name == "manu" && manu.status == StaffStatus.active);
    auto ada = company.org.hire(Hire(handle: "ada", name: "Ada", kind: StaffKind.agent, position: "coder", by: manu.id, persona: "careful"));
    assert(ada.persona.get == "careful");
    auto bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent, manager: "@ada"));

    // Hiring emits an event the actor is not notified of.
    auto events = company.db.all("SELECT type, summary, actor_id FROM events ORDER BY id");
    assert(events.length == 3 && events[1]["summary"] == "@ada joined as Coder" && events[1]["actor_id"] == manu.id.value);

    assert(collectExceptionMsg(company.org.hire(Hire(handle: "Bad Handle", kind: StaffKind.human))) == "Handle must be lowercase letters, digits, - or _");
    assert(collectExceptionMsg(company.org.hire(Hire(handle: "ada", kind: StaffKind.agent))) == "Handle @ada is taken");
    assert(collectExceptionMsg(company.org.hire(Hire(handle: DELETED_HANDLE_PREFIX ~ "1", kind: StaffKind.agent)))
        == "Handles starting with deleted-worker- are reserved for deleted workers");
    assert(collectExceptionMsg(company.org.hire(Hire(handle: "eve", kind: StaffKind.human, model: "m"))) == "Only an agent can be hired with an account, model or effort.");
    assert(collectExceptionMsg(company.org.hire(Hire(handle: "eve", kind: StaffKind.agent, model: "m"))) == "Give both an account and a model, or neither for automatic selection.");
    assert(collectExceptionMsg(company.org.hire(Hire(handle: "eve", kind: StaffKind.agent, effort: "high"))) == "Effort needs an account and model to apply to.");
    // A rejected hire leaves nothing behind.
    assert(collectExceptionMsg(company.org.hire(Hire(handle: "eve", kind: StaffKind.agent, position: "missing"))) == "No such position: missing");
    assert(!company.org.handleTaken("eve"));

    // The lead seat is vacant, so the coder answers to the director above it; an explicit manager wins.
    assert(company.org.managersOf(ada).map!(s => s.handle).array == ["manu"]);
    assert(company.org.managersOf(bob).map!(s => s.handle).array == ["ada"]);
    assert(company.org.managersOf(manu).length == 0);
    assert(company.org.reportsOf(manu).map!(s => s.handle).array == ["ada"]);
    assert(company.org.nearestHuman(bob).get.handle == "manu" && company.org.nearestHuman(manu).isNull);
    assert(company.org.canManage(manu) && company.org.canManageCodexSandbox(manu) && !company.org.canManage(ada));

    assert(company.org.chart() == "- Director @[director]: @manu (human)\n  - Lead @[lead]: vacant\n"
        ~ "    - Coder @[coder] (worker pool · suitable models m1, claude - m2): @ada");

    // Seating twice is a no-op; an end time can be set and cleared; unseating ends the seat.
    company.org.seat(ada.id, "coder");
    assert(company.db.get("SELECT count(*) n FROM seats WHERE staff_id=?", ada.id)["n"] == 1);
    company.org.seat(ada.id, "coder", Nullable!string("2999-01-01T00:00:00.000Z"));
    assert(company.db.get("SELECT until FROM seats WHERE staff_id=?", ada.id)["until"] == "2999-01-01T00:00:00.000Z");
    company.org.seat(ada.id, "coder", Nullable!string(""));
    assert(company.db.get("SELECT until FROM seats WHERE staff_id=?", ada.id)["until"].type == Json.Type.null_);
    company.org.seat(ada.id, "lead", Nullable!string.init, "covering");
    assert(company.org.seatsOf(ada.id).map!(p => p.slug).array == ["coder", "lead"]);
    assert(company.org.managersOf(bob).length == 1 && company.org.managersOf(company.org.staff("ada")).map!(s => s.handle).array == ["manu"]);
    company.org.unseat(ada.id, "lead");
    assert(company.org.seatsOf(ada.id).map!(p => p.slug).array == ["coder"]);

    // Retiring ends every seat and hides the person from the default list.
    company.org.retire(ada.id);
    assert(company.org.seatsOf(ada.id).length == 0 && company.org.occupants(coder).length == 0);
    assert(company.org.staffList().map!(s => s.handle).array == ["manu", "bob"] && company.org.staffList(true).length == 3);
    company.db.run("UPDATE staff SET admin_retired_at='t' WHERE id=?", ada.id);
    assert(collectExceptionMsg(company.org.seat(ada.id, "coder")) == "@ada was administratively retired and cannot take a seat.");
}

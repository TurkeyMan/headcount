/// The organisation: roles, the people in them, and who answers to whom.
module headcount.company.org;

import core.time : minutes;
import std.algorithm : any, filter, map, startsWith;
import std.array : array, join, replicate;
import std.conv : to;
import std.regex : ctRegex, matchFirst, replaceFirst;
import std.string : strip, toLower;
import std.typecons : Nullable;

import headcount.agent : backendOf;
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

/// How long a retired worker's last session stays ready to be continued where it stopped.
enum REVIVAL_HOLD = 60.minutes;

/// What to change of a staff member's own settings. Null leaves a setting as it is.
struct StaffPatch
{
    Nullable!string model, account; /// empty clears the override
    Change!string effort; /// reset returns to the effort their role or model gives
    Nullable!string persona, name;
    Nullable!(string[]) expertise;
    Change!bool network; /// reset takes the role's, as below
    Change!CodexSandbox codex_sandbox;
}

/// A staff member as a colleague sees them: where they sit, what they run on, and what they are doing.
struct StaffCard
{
    import vibe.data.serialization : embedNullable;

    string handle; /// "@handle"
    string name;
    StaffKind kind;
    StaffStatus status;
    string[] positions; /// "Title (slug)"
    @embedNullable Nullable!string model, account; /// agents only
    string[] reports_to, expertise;
    Nullable!string session; /// "S-12 running"
    Nullable!string working_on; /// "T-12"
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

    /// Describe a staff member. Their expertise is their own and that of the roles they sit in.
    StaffCard describe(const Staff s)
    {
        import std.algorithm : canFind, map;
        import std.array : array;
        import std.conv : to;

        const seats = seatsOf(s.id);
        StaffCard card = {handle: "@" ~ s.handle, name: s.name, kind: s.kind, status: s.status, positions: seats.map!(p => p.title ~ " (" ~ p.slug ~ ")").array,
            reports_to: managersOf(s).map!(m => "@" ~ m.handle).array};
        if (s.kind == StaffKind.agent)
        {
            const runtime = company.runtimes.resolve(s);
            card.model = runtime.model.get("(host default)");
            card.account = runtime.account.isNull ? "(host default)" : runtime.account.get.name;
        }
        foreach (topic; company.tags.of(company.refer(s.id)) ~ seats.map!(p => company.tags.of(company.refer(p.id))).join)
            if (!card.expertise.canFind(topic)) card.expertise ~= topic;
        const session = company.sessions.active(s.id);
        if (!session.isNull)
        {
            card.session = "S-" ~ session.get.id.to!string ~ " " ~ cast(string) session.get.status;
            if (!session.get.ticket_id.isNull) card.working_on = "T-" ~ session.get.ticket_id.get.to!string;
        }
        return card;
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
            if (account.length)
            {
                const a = company.accounts.usable(account);
                if (!company.accounts.offers(a, model))
                    fail(backendOf(a).catalogueKeyed ? model ~ " is not a model " ~ a.name ~ " offers." : model ~ " is not a " ~ a.provider ~ " model; choose a model " ~ a.name ~ " offers.");
            }

            const id = StaffId(db.insert("INSERT INTO staff (handle,name,kind,manager_id,persona,created_at) VALUES (?,?,?,?,?,?)", handle,
                p.name.length ? p.name : handle, p.kind, p.manager.length ? Nullable!StaffId(staff(p.manager).id) : Nullable!StaffId.init,
                p.persona.length ? Nullable!string(p.persona) : Nullable!string.init, now()));
            if (account.length)
            {
                StaffPatch pair = {account: Nullable!string(account), model: Nullable!string(model)};
                if (p.effort.length) pair.effort = Change!string.set(p.effort);
                set(handle, pair);
            }
            if (p.position.length) seat(id, p.position);
            company.events.emit(Emit(type: "staff.hired", entity: company.refer(id), actor: p.by,
                summary: "@" ~ handle ~ " joined" ~ (p.position.length ? " as " ~ position(p.position).title : "")));
            return staff(id);
        });
    }

    /**
     * Change a staff member's own settings. A model or account set here overrides what their role offers, and an
     * empty one clears the override. Changing either drops their effort unless one is given with it, since an
     * effort belongs to the model it was chosen for.
     */
    Staff set(string handle, StaffPatch patch)
    {
        import std.uni : isControl;

        return db.tx({
            const s = staff(handle);
            const name = patch.name.isNull ? s.name : patch.name.get.strip;
            if (!patch.name.isNull && (!name.length || name.jsLength > 120 || patch.name.get.any!(c => isControl(c))))
                fail("Name must be 1–120 characters with no control characters.");
            if (!patch.expertise.isNull) company.tags.set(company.refer(s.id), patch.expertise.get);
            if (patch.model.get("").length) company.accounts.providerOf(patch.model.get); // refuses a model no account that runs sessions offers
            Staff next = cast(Staff) s;
            if (!patch.model.isNull) next.model = patch.model.get.length ? patch.model : Nullable!string.init;
            if (!patch.account.isNull) next.account_id = patch.account.get.length ? Nullable!AccountId(company.accounts.usable(patch.account.get).id) : Nullable!AccountId.init;
            const changedPair = next.model != s.model || next.account_id != s.account_id;
            next.effort = patch.effort.given ? patch.effort.value : changedPair ? Nullable!string.init : s.effort;
            if (next.effort.get("").length && (next.effort != s.effort || changedPair))
            {
                const runtime = company.runtimes.resolve(next);
                company.runtimes.checkEffort(runtime.account.isNull ? company.accounts.fallback : runtime.account, runtime.model, next.effort, runtime.provider);
            }
            if ((patch.network.given || patch.codex_sandbox.given) && s.kind != StaffKind.agent) fail("@" ~ s.handle ~ " is a human; only agents have shell and network access.");
            if (patch.network.given) next.network = patch.network.value.isNull ? Nullable!long.init : Nullable!long(patch.network.value.get ? 1 : 0);
            if (patch.codex_sandbox.given) next.codex_sandbox = patch.codex_sandbox.value;
            db.run("UPDATE staff SET network=?, codex_sandbox=? WHERE id=?", next.network, next.codex_sandbox, s.id);
            db.run("UPDATE staff SET model=?, account_id=?, effort=?, persona=?, name=?, name_custom=? WHERE id=?", next.model, next.account_id, next.effort,
                patch.persona.isNull ? s.persona : patch.persona.get.length ? patch.persona : Nullable!string.init, name, patch.name.isNull ? s.name_custom : 1, s.id);
            return staff(s.id);
        });
    }

    /**
     * Pause or resume an agent. While paused nothing of theirs runs: no session starts, and word for them
     * waits. An agent in the middle of a turn is asked to end it there, and is told to carry on when resumed;
     * with `stopNow` the turn is cut short if it does not end soon. Returns what happened, in words.
     */
    string setPaused(StaffId by, string handle, bool paused, bool stopNow = false)
    {
        return db.tx({
            const me = staff(by), who = staff(handle);
            const at = "@" ~ who.handle;
            if (who.kind != StaffKind.agent) fail(at ~ " is a human; only agents can be paused.");
            if (who.status == StaffStatus.retired) fail(at ~ " has left; there is nothing to pause.");
            auto managers = managersOf(who).map!(m => m.id).array;
            if (me.kind != StaffKind.human && !managers.any!(m => m == me.id)) fail("Only a human or " ~ at ~ "'s manager can pause or resume them.");
            if (who.id == me.id) fail("You cannot pause yourself. Use session_end, or ask your manager.");
            const live = company.sessions.active(who.id);
            const session = live.isNull ? "" : "S-" ~ live.get.id.to!string;
            const running = !live.isNull && live.get.status == SessionStatus.running;
            if (paused)
            {
                const already = who.status == StaffStatus.paused;
                if (!already) db.run("UPDATE staff SET status='paused' WHERE id=?", who.id);
                const stopping = stopNow && running;
                // Every pause is said to the agent, so that it stops where it is and knows to carry on from there.
                if (running && (stopping || !already)) db.run("UPDATE sessions SET pause_now=? WHERE id=?", cast(long) (stopping ? PauseAsk.stop : PauseAsk.ask), live.get.id);
                if (already && !stopping) return at ~ " is already paused.";
                if (!already)
                    company.events.emit(Emit(type: "staff.paused", entity: company.refer(who.id), actor: by, notify: managers,
                        summary: "@" ~ me.handle ~ " paused " ~ at ~ (session.length ? " (" ~ session ~ ")" : "") ~ ". Nothing of theirs runs until they are resumed; notices to them wait."));
                return "Paused " ~ at ~ ". " ~ (stopping ? session ~ " is asked to pause, is stopped if it does not within half a minute, and carries on from there when resumed."
                    : running ? session ~ " is asked to pause where it is, and carries on from there when resumed." : "No session of theirs will start until they are resumed.");
            }
            if (who.status != StaffStatus.paused) return at ~ " is not paused.";
            db.run("UPDATE staff SET status='active' WHERE id=?", who.id);
            // A stop that was asked for and not yet carried out is dropped.
            if (!live.isNull) db.run("UPDATE sessions SET pause_now=0 WHERE id=?", live.get.id);
            company.sessions.pauseOver(who.id);
            company.events.emit(Emit(type: "staff.resumed", entity: company.refer(who.id), actor: by, notify: managers,
                summary: "@" ~ me.handle ~ " resumed " ~ at ~ (session.length ? " (" ~ session ~ ")" : "") ~ "."));
            return "Resumed " ~ at ~ "." ~ (live.isNull ? "" : " " ~ session ~ " carries on" ~ (live.get.status == SessionStatus.queued ? " with what was waiting for it" : "") ~ ".");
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
        archiveThreads(staffId);
        db.run("UPDATE seats SET until=? WHERE staff_id=? AND (until IS NULL OR until>?)", now(), staffId, now());
    }

    /**
     * Queue the threads and sessions made for this person to be archived, each in the account store it was
     * made in. The host does it once the revival hold is over, or at once for one that failed before.
     */
    void archiveThreads(StaffId staffId)
    {
        import std.datetime.systime : Clock;
        import std.datetime.timezone : UTC;
        import headcount.db : timestamp;

        db.run(`INSERT INTO native_threads (runtime,thread_id,session_id,staff_id,account_id,profile,created_at)
            SELECT 'codex', import_fork, id, staff_id, import_account_id, import_profile, ? FROM sessions
            WHERE staff_id=? AND runtime='codex' AND import_fork IS NOT NULL AND import_account_id IS NOT NULL AND import_profile IS NOT NULL
              AND COALESCE(import_ancestor,0)=0
            ON CONFLICT(profile, thread_id) DO NOTHING`, now(), staffId);
        // Each queueing is a new generation, so that a job still holding an earlier one never acts on this one.
        db.run(`UPDATE native_threads SET archive='pending', generation=generation+1, attempts=0, next_at=CASE WHEN archive='failed' THEN ? ELSE ? END, error=NULL
            WHERE staff_id=? AND (archive IS NULL OR archive='failed')`, now(), (Clock.currTime(UTC()) + REVIVAL_HOLD).timestamp, staffId);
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

    /**
     * The moment to hold a seat's end against, to tell who sits now: the last end that has passed. No seat ends between
     * it and now, so the answer is the same; but it stands still until one does, and a read that asks by it can be
     * answered from memory.
     */
    string seatMoment()
    {
        import std.range : assumeSorted;

        auto ends = db.derive("seat ends", () => db.all("SELECT DISTINCT until FROM seats WHERE until IS NOT NULL ORDER BY until").map!(r => r["until"].get!string).array);
        auto passed = ends.assumeSorted.lowerBound(now() ~ "\0");
        return passed.length ? passed[$ - 1] : "";
    }

    /// The roles a staff member sits in now, oldest seat first.
    Position[] seatsOf(StaffId staffId)
    {
        return db.list!Position("SELECT p.* FROM positions p JOIN seats s ON s.position_id=p.id WHERE s.staff_id=? AND (s.until IS NULL OR s.until>?) ORDER BY s.id",
            staffId, seatMoment);
    }

    /// Who sits in a role now.
    Staff[] occupants(PositionId positionId)
    {
        return db.list!Staff("SELECT st.* FROM staff st JOIN seats s ON s.staff_id=st.id WHERE s.position_id=? AND (s.until IS NULL OR s.until>?) AND st.status<>'retired' ORDER BY s.id",
            positionId, seatMoment);
    }

    // ── authority ──

    /// Humans manage, and so does anyone seated in a managing role.
    bool canManage(const Staff s)
    {
        return s.kind == StaffKind.human || seatsOf(s.id).any!(p => p.can_manage);
    }

    /// Whether this person may merge pull requests now.
    bool mayMerge(const Staff s)
    {
        return s.status == StaffStatus.active && canManage(s);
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
        return managersAbove(s.id, seatsOf(s.id));
    }

    /// Whoever sits in the nearest occupied role above each of these roles, other than the person themself.
    Staff[] managersAbove(StaffId staffId, const Position[] seats)
    {
        Staff[] managers;
        foreach (seat; seats)
        {
            Position pos = cast(Position) seat;
            // Walk up past vacant roles; the hop limit guards against a reporting loop.
            for (int hops = 0; pos.reports_to.get(PositionId.init) && hops < 20; hops++)
            {
                auto above = occupants(pos.reports_to.get).filter!(o => o.id != staffId).array;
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
    // A seat that ends later is held now, and one whose end has passed is not.
    const ends = company.org.seatMoment;
    assert(ends < now() && company.org.seatsOf(ada.id).length == 1);
    company.db.run("UPDATE seats SET until='2020-01-01T00:00:00.000Z' WHERE staff_id=?", ada.id);
    assert(company.org.seatMoment == "2020-01-01T00:00:00.000Z" && !company.org.seatsOf(ada.id).length);
    company.db.run("UPDATE seats SET until='2999-01-01T00:00:00.000Z' WHERE staff_id=?", ada.id);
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

/**
 * Starting queued sessions.
 *
 * A session queued for a turn starts as soon as there is room for it and nothing says to wait. It waits
 * while its agent is paused, while a provider's safety stop waits for a person, while an outage it hit backs off, and while the account it would run on has no
 * quota left; in that last case its role may move it to another account, or hand its work to a fresh session.
 * Nothing here runs a turn: that is the launcher's business, and it says when the turn has ended.
 */
module headcount.host.dispatch;

import core.time : Duration, minutes, MonoTime, msecs, seconds;
import std.conv : to;
import std.datetime.systime : SysTime;
import std.typecons : Nullable;

import headcount.agent : Account, UsageWindow;
import headcount.agent.selection : knownExhaustion;
import headcount.background : background;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.handover : Exhausted, Handovers;
import headcount.company.sessions : providerStop, switchState;
import headcount.company.types;
import headcount.db : DB, parseTime;

import vibe.data.json : Json;

/// How long a session that hit an outage waits before each further try.
immutable Duration[] OUTAGE_BACKOFF = [1.minutes, 5.minutes, 15.minutes];

/// How long a session waits for its record to be read beside the server's thread. After that it starts, and reads it itself.
private enum READ_WITHIN = 20.seconds;

/// The wait before the try after `attempts` of them, with a little that differs by session and never changes, so that a restart moves no deadline.
Duration outageDelay(SessionId session, long attempts)
{
    const step = attempts < 1 ? 0 : attempts > OUTAGE_BACKOFF.length ? OUTAGE_BACKOFF.length - 1 : attempts - 1;
    return OUTAGE_BACKOFF[step] + (session.value * 7919 % 10_001).msecs;
}

/**
 * The room turns run in. A server that runs several companies gives their hosts one room, so that the limit is
 * on all of them together; when it is full, the host that has waited longest starts the next turn.
 */
final class Room
{
    /// How many turns may run at once.
    size_t max;

    private size_t taken;
    private Object[] waiting; // in the order they began to wait

    this(size_t max = 100)
    {
        this.max = max;
    }

    /// How many turns are running in it.
    size_t busy() const => taken;

    /// Whether `who` may start a turn now. One who may not keeps a place in the line.
    bool open(Object who)
    {
        import std.algorithm : canFind;

        if (taken < max && (!waiting.length || waiting[0] is who)) return true;
        if (!waiting.canFind!(w => w is who)) waiting ~= who;
        return false;
    }

    /// `who` starts a turn, and goes to the back of the line for the next.
    void enter(Object who)
    {
        ++taken;
        leaveLine(who);
    }

    /// A turn is over.
    void leave()
    {
        if (taken) --taken;
    }

    /// `who` has nothing waiting to start.
    void leaveLine(Object who)
    {
        import std.algorithm : filter;
        import std.array : array;

        waiting = waiting.filter!(w => w !is who).array;
    }
}

final class Dispatch
{
    private Company company;
    private DB db;
    private void delegate(string) log;
    private void delegate(SessionId, string) note;

    /// The room its turns run in: its own, unless it is given one to share.
    Room room;
    import headcount.host.clauderetry : ClaudeRetry;
    ClaudeRetry retry;

    /// How many turns may run at once, in the room it has.
    size_t maxConcurrent() const => room.max;
    /// ditto
    void maxConcurrent(size_t most)
    {
        room.max = most;
    }

    /// Starts a session's turn. It calls `ended` when the turn is over, however it ended. Null until this host runs turns: nothing is started.
    void delegate(SessionId session) launch;

    private bool[SessionId] running;
    private MonoTime[SessionId] reading; // those whose records are being read before they start, and since when
    // What each waiting session was last said to wait for, so that it is said once.
    private string[SessionId] exhaustionWait, migrationWait;

    /// `note` writes a line into a session's own log.
    this(Company company, void delegate(string) log, void delegate(SessionId, string) note)
    {
        this.company = company;
        db = company.db;
        this.log = log;
        this.note = note;
        room = new Room;
    }

    /// How many turns are running.
    size_t busy() const => running.length;

    /// Whether this host is running a session's turn.
    bool runs(SessionId session) const => (session in running) !is null;

    /// The launcher's word that a turn is over.
    void ended(SessionId session)
    {
        if (running.remove(session)) room.leave();
    }

    // How many tries in a row an outage has cost a session, and when the last put it on hold. A turn that got through ends the count.
    private long outageAttempts(SessionId session, out Nullable!SysTime heldAt)
    {
        long attempts;
        foreach (e; db.all("SELECT type, created_at FROM events WHERE entity_type='session' AND entity_id=? AND type IN ('session.held','session.retried','session.recovered') ORDER BY id DESC", session))
        {
            if (e["type"] == "session.recovered") break;
            ++attempts;
            if (heldAt.isNull && e["type"] == "session.held") heldAt = parseTime(e["created_at"].get!string);
        }
        return attempts;
    }

    /**
     * Queued work on an account that has run out: its role may move it. A move shows from the next pass; a wait
     * is said once to the agent's managers.
     */
    private Handovers.Migration.Outcome onExhausted(const Session s, const Account a, Exhausted why)
    {
        alias Outcome = Handovers.Migration.Outcome;
        const name = "[S-" ~ s.id.to!string ~ "] ";
        Handovers.Migration moved;
        try moved = company.handovers.migrate(s.id, a.id, why);
        catch (Exception e) moved = Handovers.Migration(Outcome.wait, reason: e.msg);
        if (moved.outcome == Outcome.skip) return moved.outcome;
        if (moved.outcome != Outcome.wait)
        {
            migrationWait.remove(s.id);
            log(name ~ a.name ~ " ran out: " ~ (moved.outcome == Outcome.swap ? "switching" : "handed over to S-" ~ moved.session.to!string) ~ " to " ~ moved.to);
            return moved.outcome;
        }
        if (migrationWait.get(s.id, null) == moved.reason) return moved.outcome;
        migrationWait[s.id] = moved.reason;
        const me = company.org.staff(s.staff_id);
        log(name ~ a.name ~ " ran out; waiting for it: " ~ moved.reason);
        StaffId[] managers;
        foreach (m; company.org.managersOf(me)) managers ~= m.id;
        company.events.emit(Emit(type: "session.migration_waiting", entity: company.refer(s.id), notify: managers,
            summary: "@" ~ me.handle ~ "'s account " ~ a.name ~ " ran out and S-" ~ s.id.to!string ~ " waits for it" ~ (why.until.length ? " (until " ~ why.until ~ ")" : "") ~ ": " ~ moved.reason,
            payload: Json(["account": Json(a.name), "reason": Json(moved.reason), "until": why.until.length ? Json(why.until) : Json(null)])));
        return moved.outcome;
    }

    private static bool flag(Json state, string name) => state[name].type == Json.Type.bool_ && state[name].get!bool;
    private static bool has(Json state, string name) => state[name].type != Json.Type.undefined && state[name].type != Json.Type.null_;

    // Why a session must not start on an account now; true when it waits or has been moved.
    private bool waitsOnQuota(const Session s, const Account a, string model, SysTime at)
    {
        const state = switchState(s);
        // A limit the account ran into holds everything on it that the limit covers.
        auto hold = company.accounts.pause(a, model, at);
        if (!hold.isNull && retry !is null && retry.permits(company, s.id, a.id, model, false)) return false;
        if (!hold.isNull)
        {
            if (!has(state, "pending")) onExhausted(s, a, Exhausted(hold.get.reason, hold.get.until));
            return true;
        }
        auto known = knownExhaustion(a, model, at);
        if (known.isNull) return false;
        const key = known.get.key.get(known.get.label);
        // A pair someone chose is never moved, so it must not start into quota known to be used up. It waits, and is
        // looked at again each pass: a reset or a newer reading lets it go. Nothing is paused, since one model's
        // quota says nothing of the account's other models.
        if (flag(state, "explicit") && !has(state, "pending"))
        {
            if (exhaustionWait.get(s.id, null) != key)
            {
                exhaustionWait[s.id] = key;
                const until = known.get.resets_at.isNull ? " until usage is refreshed" : " until " ~ known.get.resets_at.get;
                note(s.id, "WAITING: " ~ a.name ~ " has used all of " ~ key ~ " for " ~ model ~ until);
                log("[S-" ~ s.id.to!string ~ "] waiting: " ~ a.name ~ " " ~ key ~ " exhausted for " ~ model ~ until);
            }
            return true;
        }
        // Work its role may move goes now, without spending a turn to find the limit; work it may not starts as before.
        if (flag(state, "explicit") || has(state, "pending") || s.account_id.get(AccountId.init) != a.id) return false;
        return onExhausted(s, a, Exhausted(key ~ " used up", known.get.resets_at.get("")))  != Handovers.Migration.Outcome.skip;
    }

    // Whether a session's record is known, which starting its turn asks for. A long one not read since the server
    // started is read on another thread first, and the session starts on a later pass.
    private bool recordRead(SessionId id)
    {
        if (company.db.context is null || company.records.ready(id.value))
        {
            reading.remove(id);
            return true;
        }
        const now = MonoTime.currTime;
        if (auto since = id in reading) return now - *since > READ_WITHIN;
        reading[id] = now;
        background({ company.records.warm(id.value); });
        return false;
    }

    /// Start every queued session that may start now. Returns whether one was left waiting for room.
    bool pass(SysTime at)
    {
        if (launch is null) return false;
        // A paused agent's queued session waits, a worker's first one too.
        foreach (s; db.list!Session("SELECT x.* FROM sessions x JOIN staff st ON st.id=x.staff_id WHERE x.status='queued' AND st.status<>'paused' ORDER BY x.updated_at"))
        {
            if (s.id in running || !providerStop(s).isNull) continue;
            if (!room.open(this)) return true;
            if (s.error.get("").length)
            {
                Nullable!SysTime heldAt;
                const attempts = outageAttempts(s.id, heldAt);
                if (!heldAt.isNull && at < heldAt.get + outageDelay(s.id, attempts)) continue;
            }
            const target = company.handovers.dispatchTarget(s);
            if (!target.account.isNull && waitsOnQuota(s, target.account.get, target.model.get(""), at)) continue;
            if (!recordRead(s.id)) continue;
            exhaustionWait.remove(s.id);
            migrationWait.remove(s.id);
            running[s.id] = true;
            room.enter(this);
            launch(s.id);
        }
        room.leaveLine(this);
        return false;
    }
}

unittest
{
    import core.time : hours;
    import std.algorithm : canFind;
    import std.datetime.systime : Clock;
    import std.datetime.timezone : UTC;

    import headcount.agent : AccountKind, Model, QuotaHold, UsageReading, WEEK_MS;
    import headcount.company : testCompany, testPosition;
    import headcount.company.accounts : AccountSpec;
    import headcount.company.org : Hire;
    import headcount.db : now, timestamp;

    assert(outageDelay(SessionId(1), 1) == 1.minutes + 7919.msecs && outageDelay(SessionId(1), 9) == 15.minutes + 7919.msecs && outageDelay(SessionId(0), 0) == 1.minutes);

    auto company = testCompany();
    scope (exit) company.close();
    company.accounts.hostAccount = "";
    const at = Clock.currTime(UTC());
    UsageReading seen;
    seen.ok = true;
    seen.checked_at = at.timestamp;
    Model opus = {id: "claude-opus-5-5"};
    seen.models = [opus];
    seen.windows = [UsageWindow(Nullable!string("claude:seven_day"), Nullable!long(WEEK_MS), "Weekly", Nullable!double(20), Nullable!string((at + 1.hours).timestamp))];
    AccountSpec spec = {name: "main", provider: "claude", kind: AccountKind.profile, value: "C:/profiles/main"};
    const main = company.accounts.define(spec).id;
    company.accounts.setUsage(main, seen);
    company.org.hire(Hire(handle: "manu", kind: StaffKind.human));
    const coder = testPosition(company, "coder", "Coder", PositionId.init, "worker");
    SessionId queue(string handle)
    {
        const who = company.org.hire(Hire(handle: handle, kind: StaffKind.agent, position: "coder", manager: "manu")).id;
        return SessionId(company.db.insert("INSERT INTO sessions (staff_id,position_id,status,prompt,runtime,model,account_id,created_at,updated_at) VALUES (?,?,'queued','Go.','claude','claude-opus-5-5',?,?,?)",
            who, coder, main, now(), now()));
    }

    string[] said;
    SessionId[] started;
    auto dispatch = new Dispatch(company, (line) { said ~= line; }, (session, line) { said ~= line; });
    const first = queue("ada"), second = queue("bea"), third = queue("cy");

    // Nothing starts until something can run a turn; then as many as there is room for, oldest first.
    assert(!dispatch.pass(at) && !started.length);
    dispatch.launch = (session) { started ~= session; };
    dispatch.maxConcurrent = 2;
    assert(dispatch.pass(at) && started == [first, second] && dispatch.busy == 2 && dispatch.runs(first));
    // A turn still running is not started again, and its ending makes room.
    company.db.run("UPDATE sessions SET status='running' WHERE id IN (?,?)", first, second);
    dispatch.ended(first);
    assert(!dispatch.pass(at) && started == [first, second, third]);
    dispatch.ended(second);
    dispatch.ended(third);
    company.db.run("UPDATE sessions SET status='idle'");

    // A paused agent's session waits.
    const paused = queue("dee");
    company.db.run("UPDATE staff SET status='paused' WHERE handle='dee'");
    dispatch.pass(at);
    assert(!started.canFind(paused));
    company.db.run("UPDATE staff SET status='active' WHERE handle='dee'");

    // An account held by a limit starts nothing; the role moves nothing, so the session simply waits for the hold to pass.
    auto reading = company.accounts.get(main).usage.get;
    reading.setHolds([QuotaHold((at + 1.hours).timestamp, "weekly limit")]);
    company.db.run("UPDATE accounts SET usage_json=? WHERE id=?", reading.toJson, main);
    dispatch.pass(at);
    assert(!started.canFind(paused));
    dispatch.pass(at + 2.hours);
    assert(started[$ - 1] == paused);
    dispatch.ended(paused);
    company.db.run("UPDATE sessions SET status='idle'");

    // A session an outage put on hold waits out its backoff, however many passes come by.
    const held = queue("eve");
    company.db.run("UPDATE sessions SET error='503 overloaded' WHERE id=?", held);
    company.events.emit(Emit(type: "session.held", entity: company.refer(held), summary: "held"));
    dispatch.pass(Clock.currTime(UTC()) + 30.seconds);
    assert(!started.canFind(held));
    dispatch.pass(Clock.currTime(UTC()) + 3.hours);
    assert(started[$ - 1] == held);
}

unittest
{
    // Two hosts share a room of one: whichever waited first starts next, and one just served goes behind the other.
    auto room = new Room(1);
    auto a = new Object, b = new Object;
    assert(room.open(a));
    room.enter(a);
    assert(!room.open(b) && !room.open(a) && room.busy == 1);
    room.leave();
    assert(!room.open(a) && room.open(b));
    room.enter(b);
    room.leave();
    assert(room.open(a));
    // One with nothing left to start holds no one up.
    room.max = 2;
    room.enter(a);
    assert(room.open(b));
    room.leaveLine(b);
    room.leave();
    room.leave();
    assert(room.busy == 0 && room.open(b));

    // Raising the limit lets in who waited for a place.
    room.max = 1;
    room.enter(b);
    assert(!room.open(a));
    room.max = 2;
    assert(room.open(a));
}

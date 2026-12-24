/**
 * What turns drew from their sign-in's plan, for a client that reports only how much of its weekly limits is left.
 *
 * Turns that overlap on one sign-in form a cluster. The limits are read before its first turn and after its last, and
 * what went between is shared among its turns by their tokens. A plan's weekly amount is its monthly price x 12 / 52,
 * split between the weekly limits by fixed weights. It is an estimate, never a bill: whatever cannot be trusted leaves
 * the turns without one, and never at zero.
 *
 * Nothing here runs a client or touches the database; `headcount.host.planuse` does.
 */
module headcount.agent.planuse;

import std.algorithm : any, canFind, filter, map, sum;
import std.array : array, join;
import std.math : isFinite;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

/// The name of this way of working it out, kept with every cluster.
enum ALLOCATION_VERSION = "agy-weekly-v1";

/// A weekly limit, the name people know it by, and its share of the plan's amount. Google gives no split: half each is an assumption.
struct WeeklyShare
{
    string id, label;
    double weight;
}

/// ditto. The share of a limit that could not be measured is never given to the other.
immutable WEEKLY_SHARES = [WeeklyShare("gemini-weekly", "Gemini", 0.5), WeeklyShare("3p-weekly", "Claude/GPT", 0.5)];

/// A plan's weekly amount.
double weeklyUsd(double usdMonth) => usdMonth * 12 / 52;

/// One weekly limit as one reading gave it. `left` is null when it gave no fraction from 0 to 1.
struct WeeklyLimit
{
    Nullable!double left;
    string reset; /// when it resets; empty when that was not said
}

/// One reading of a sign-in's weekly limits by their IDs, or why it failed.
struct WeeklyRead
{
    WeeklyLimit[string] limits;
    string error;
}

private Json at(const Json j, string key) => j.type == Json.Type.object ? cast() j[key] : Json.undefined;
private string text(const Json j) => j.type == Json.Type.string ? j.get!string : null;
private Nullable!double number(const Json j) => j.type == Json.Type.int_ ? Nullable!double(cast(double) j.get!long)
    : j.type == Json.Type.float_ ? Nullable!double(j.get!double) : Nullable!double.init;

/// The weekly limits in what `agy usage --json` answered. Its five-hour limits even out load, and say nothing of a plan.
WeeklyRead weeklyRead(string answer)
{
    import headcount.db : parseTime, timestamp;

    WeeklyRead r;
    Json said;
    try said = parseJsonString(answer);
    catch (Exception) return WeeklyRead(null, "unreadable JSON");
    const groups = at(at(at(said, "command"), "data"), "groups");
    if (groups.type != Json.Type.array) return WeeklyRead(null, "no quota groups");
    foreach (g; groups.get!(Json[]))
    {
        const buckets = at(g, "buckets");
        if (buckets.type != Json.Type.array) continue;
        foreach (b; buckets.get!(Json[]))
        {
            if (text(at(b, "window")) != "weekly" || at(b, "id").type != Json.Type.string) continue;
            const left = number(at(b, "remaining_fraction"));
            const reset = parseTime(text(at(b, "reset_time")));
            WeeklyLimit limit;
            if (!left.isNull && left.get >= 0 && left.get <= 1) limit.left = left;
            if (!reset.isNull) limit.reset = reset.get.timestamp;
            r.limits[text(at(b, "id"))] = limit;
        }
    }
    return r;
}

/// What several readings taken together say. It is kept as JSON, for whoever wants to check an estimate.
struct WeeklyEvidence
{
    enum State : string { agreed = "agreed", conflict = "conflict", invalid = "invalid", missing = "missing" }

    static struct Found
    {
        State state = State.missing;
        WeeklyLimit[] values; /// the different values read; one when they agreed
    }

    string at; /// when the readings were begun
    size_t reads, failed;
    string[] errors;
    Found[string] limits;

    /// Whether readings contradicted one another: more of them would not help.
    bool conflict() const => limits.byValue.any!(f => f.state == State.conflict);

    Json json() const
    {
        Json one(const WeeklyLimit l) => Json(["remaining": l.left.isNull ? Json(null) : Json(l.left.get), "reset": l.reset.length ? Json(l.reset) : Json(null)]);
        auto found = Json.emptyObject;
        foreach (id, f; limits)
        {
            if (f.state == State.agreed) found[id] = one(f.values[0]);
            else found[id] = Json(["values": Json(f.values.map!(v => one(v)).array)]);
            found[id]["state"] = cast(string) f.state;
        }
        auto j = Json(["at": Json(at), "reads": Json(reads), "failed": Json(failed), "buckets": found]);
        if (errors.length) j["errors"] = Json(errors.map!(e => Json(e)).array);
        if (conflict) j["stopped"] = "conflict";
        return j;
    }

    /// Evidence as it was kept. Only limits that were agreed on are of use later, and only those are read back.
    static Nullable!WeeklyEvidence kept(string stored)
    {
        WeeklyEvidence e;
        Json j;
        try j = parseJsonString(stored);
        catch (Exception) return Nullable!WeeklyEvidence.init;
        const found = .at(j, "buckets");
        if (found.type != Json.Type.object) return Nullable!WeeklyEvidence.init;
        e.at = text(.at(j, "at"));
        foreach (string id, const Json f; found)
        {
            const left = number(.at(f, "remaining"));
            if (text(.at(f, "state")) == State.agreed && !left.isNull) e.limits[id] = Found(State.agreed, [WeeklyLimit(left, text(.at(f, "reset")))]);
            else e.limits[id] = Found(State.missing);
        }
        return Nullable!WeeklyEvidence(e);
    }
}

/**
 * Put readings together. That they agree proves only that they are consistent, not that they are fresh. One that failed
 * might have disagreed, so with any failure nothing is agreed on.
 */
WeeklyEvidence evidence(const WeeklyRead[] reads, string at)
{
    alias State = WeeklyEvidence.State;
    WeeklyEvidence e = {at: at, reads: reads.length};
    auto ids = WEEKLY_SHARES.map!(s => s.id).array;
    foreach (r; reads)
    {
        if (r.error.length)
        {
            ++e.failed;
            if (!e.errors.canFind(r.error)) e.errors ~= r.error;
        }
        foreach (id; r.limits.byKey)
            if (!ids.canFind(id)) ids ~= id;
    }
    foreach (id; ids)
    {
        WeeklyLimit[] different;
        bool everywhere = reads.length > e.failed;
        foreach (r; reads)
        {
            if (r.error.length) continue;
            if (auto limit = id in r.limits)
            {
                if (!different.canFind(*limit)) different ~= *limit;
            }
            else everywhere = false;
        }
        const state = different.length > 1 ? State.conflict : e.failed || !everywhere ? State.missing : different[0].left.isNull ? State.invalid : State.agreed;
        e.limits[id] = WeeklyEvidence.Found(state, different);
    }
    return e;
}

/// How much of one weekly limit a cluster used, or why that cannot be said.
struct WeeklyChange
{
    enum State : string
    {
        measured = "measured", conflict = "conflict", invalid = "invalid", missing = "missing",
        reset = "reset", rising = "rising", outside = "outside use",
    }

    WeeklyShare share;
    State state;
    double used = 0; /// a fraction of the limit, when it was measured

    Json json() const
    {
        auto j = Json(["bucket": Json(share.id), "weight": Json(share.weight), "state": Json(cast(string) state)]);
        if (state == State.measured) j["used"] = used;
        return j;
    }
}

/**
 * What a cluster changed. Both readings must be of the same week. `previous` was taken after the sign-in's last cluster:
 * what went since then was used by something else, so this cluster's change may not be all its own either.
 */
WeeklyChange[] changes(Nullable!WeeklyEvidence before, Nullable!WeeklyEvidence after, Nullable!WeeklyEvidence previous = Nullable!WeeklyEvidence.init)
{
    alias State = WeeklyChange.State;
    alias Seen = WeeklyEvidence.State;
    enum NOTHING = 1e-9; // a fraction kept as text may come back a hair away from what it was

    static WeeklyEvidence.Found of(const Nullable!WeeklyEvidence e, string id)
    {
        if (e.isNull) return WeeklyEvidence.Found.init;
        if (auto f = id in e.get.limits) return WeeklyEvidence.Found(f.state, f.values.dup);
        return WeeklyEvidence.Found.init;
    }

    WeeklyChange change(WeeklyShare share)
    {
        const b = of(before, share.id), a = of(after, share.id), p = of(previous, share.id);
        if (b.state == Seen.conflict || a.state == Seen.conflict) return WeeklyChange(share, State.conflict);
        if (b.state == Seen.invalid || a.state == Seen.invalid) return WeeklyChange(share, State.invalid);
        if (b.state != Seen.agreed || a.state != Seen.agreed) return WeeklyChange(share, State.missing);
        const from = b.values[0], to = a.values[0];
        // A limit nothing has used may name no reset until something does. One that was named and is another now began a new week.
        if (from.reset.length && to.reset != from.reset) return WeeklyChange(share, State.reset);
        if (to.left.get > from.left.get) return WeeklyChange(share, State.rising);
        if (p.state == Seen.agreed && (!p.values[0].reset.length || p.values[0].reset == from.reset) && from.left.get < p.values[0].left.get - NOTHING)
            return WeeklyChange(share, State.outside);
        return WeeklyChange(share, State.measured, from.left.get - to.left.get);
    }

    return WEEKLY_SHARES.map!(s => change(s)).array;
}

/// A turn of a cluster and the tokens it was charged with.
struct ClusterTurn
{
    long ledger_id;
    Nullable!long tokens_in, tokens_out, cache_read;

    /// All its tokens, each counted once; null when it was charged with none.
    Nullable!double weight() const
    {
        double n = 0;
        foreach (part; [tokens_in, cache_read, tokens_out])
        {
            if (part.isNull) continue;
            if (part.get < 0) return Nullable!double.init;
            n += part.get;
        }
        return n > 0 ? Nullable!double(n) : Nullable!double.init;
    }
}

/// A turn's estimate: "estimated", "partial" when only some of the limits could be measured, or "unestimated".
struct TurnEstimate
{
    long ledger_id;
    Nullable!double usd;
    string status;
    Nullable!string reason;
}

/**
 * Share out what a cluster used. A turn without tokens to weigh it by, or one that left no record (`unrecorded`), leaves
 * all of them without an estimate: the others would be given its share.
 */
TurnEstimate[] allocate(const ClusterTurn[] turns, const WeeklyChange[] changes, Nullable!double usdWeek, long unrecorded = 0)
{
    alias State = WeeklyChange.State;
    TurnEstimate[] none(string why) => turns.map!(t => TurnEstimate(t.ledger_id, Nullable!double.init, "unestimated", Nullable!string(why))).array;

    if (unrecorded > 0) return none("unrecorded turn");
    if (usdWeek.isNull) return none("no plan");
    auto measured = changes.filter!(c => c.state == State.measured).array, withheld = changes.filter!(c => c.state != State.measured).array;
    if (!measured.length)
    {
        string[] why;
        foreach (c; withheld)
            if (!why.canFind(c.state)) why ~= c.state;
        return none(why.join("/"));
    }
    if (turns.any!(t => t.weight.isNull)) return none("missing token counts");
    // What was measured and what was not is said, so that a zero reads as "nothing seen there" and not as the turn's cost.
    Nullable!string part;
    if (withheld.length)
        part = "measured " ~ measured.map!(c => c.share.label).join(", ") ~ "; withheld " ~ withheld.map!(c => c.share.label ~ " (" ~ c.state ~ ")").join(", ");
    const total = measured.map!(c => usdWeek.get * c.share.weight * c.used).sum, tokens = turns.map!(t => t.weight.get).sum;
    return turns.map!(t => TurnEstimate(t.ledger_id, Nullable!double(total * t.weight.get / tokens), withheld.length ? "partial" : "estimated", part)).array;
}

version (unittest)
{
    package(headcount) enum TEST_RESET = "2026-12-22T05:32:52.000Z";

    /// What the client answers when so much of each limit is left.
    package(headcount) string testUsage(double gemini, double others = 1, string reset = TEST_RESET)
    {
        import std.format : format;

        return format(`{"command":{"data":{"groups":[{"name":"Gemini","buckets":[{"id":"gemini-weekly","window":"weekly","remaining_fraction":%.17g%s},`
            ~ `{"id":"gemini-5h","window":"5h","remaining_fraction":0.1,"reset_time":"2026-12-16T16:44:21Z"}]},`
            ~ `{"name":"3P","buckets":[{"id":"3p-weekly","window":"weekly","remaining_fraction":%.17g}]}]}}}`,
            gemini, reset.length ? `,"reset_time":"` ~ reset ~ `"` : "", others);
    }
}

unittest
{
    import std.math : isClose;

    alias State = WeeklyChange.State;
    alias Seen = WeeklyEvidence.State;
    alias Some = Nullable!WeeklyEvidence;
    Some seen(double gemini, double others = 1, string reset = TEST_RESET)
    {
        const r = weeklyRead(testUsage(gemini, others, reset));
        return Some(evidence([r, r], "now"));
    }

    ClusterTurn turn(long id, long tokens) => ClusterTurn(id, Nullable!long(tokens), Nullable!long(0), Nullable!long(0));

    // Only weekly limits are read, and a fraction that is none is known not to be one.
    auto r = weeklyRead(testUsage(0.5));
    assert(r.limits.length == 2 && r.limits["gemini-weekly"] == WeeklyLimit(Nullable!double(0.5), TEST_RESET) && !r.limits["3p-weekly"].reset.length);
    assert(weeklyRead(testUsage(1.5)).limits["gemini-weekly"].left.isNull && weeklyRead("no").error == "unreadable JSON" && weeklyRead("{}").error == "no quota groups");

    // Readings agree, contradict one another, or are not enough. With one that failed, nothing is agreed on.
    WeeklyRead read(double gemini, double others = 1) => weeklyRead(testUsage(gemini, others));
    const failed = WeeklyRead(null, "timed out");
    assert(evidence([read(0.9), read(0.9)], "now").limits["gemini-weekly"].state == Seen.agreed);
    auto mixed = evidence([read(0.9), read(0.8), failed, failed], "now");
    assert(mixed.conflict && mixed.failed == 2 && mixed.errors == ["timed out"] && mixed.limits["gemini-weekly"].values.length == 2 && mixed.limits["3p-weekly"].state == Seen.missing);
    assert(evidence([read(0.9), failed], "now").limits["gemini-weekly"].state == Seen.missing && evidence(null, "now").limits["3p-weekly"].state == Seen.missing);
    assert(evidence([read(1.5)], "now").limits["gemini-weekly"].state == Seen.invalid);

    // It is kept and read back.
    auto again = WeeklyEvidence.kept(seen(0.9867628216743469).get.json.toString).get;
    assert(again.limits["gemini-weekly"].state == Seen.agreed && again.limits["gemini-weekly"].values[0].reset == TEST_RESET);
    assert(WeeklyEvidence.kept(mixed.json.toString).get.limits["gemini-weekly"].state == Seen.missing && WeeklyEvidence.kept("no").isNull);
    assert(changes(seen(0.9867628216743469), seen(0.9), Some(again))[0].state == State.measured);

    // What a cluster changed, or why that is not known.
    State first(Some before, Some after, Some previous = Some.init) => changes(before, after, previous)[0].state;
    assert(first(seen(0.1), seen(1, 1, "2026-12-29T05:32:52.000Z")) == State.reset && first(seen(0.5), seen(0.6)) == State.rising);
    assert(first(seen(0.9, 1, null), seen(0.8)) == State.measured && first(Some.init, seen(0.8)) == State.missing);
    assert(first(seen(0.7), seen(0.6), seen(0.8)) == State.outside && first(seen(0.8), seen(0.6), seen(0.8)) == State.measured);
    assert(first(Some(mixed), seen(0.6)) == State.conflict);

    // Shared by tokens; each limit at its own share of $12 a week.
    const week = Nullable!double(weeklyUsd(52));
    auto e = allocate([turn(1, 100), turn(2, 300)], changes(seen(0.9), seen(0.8, 0.95)), week);
    assert(e[0].status == "estimated" && e[0].reason.isNull && isClose(e[0].usd.get + e[1].usd.get, 12 * 0.5 * 0.1 + 12 * 0.5 * 0.05) && isClose(e[1].usd.get, 3 * e[0].usd.get));
    // One limit withheld: its share is never moved to the other.
    e = allocate([turn(1, 100)], changes(Some(evidence([read(0.98), read(0.99)], "now")), seen(0.9)), week);
    assert(e[0].status == "partial" && e[0].usd.get == 0 && e[0].reason.get == "measured Claude/GPT; withheld Gemini (conflict)");
    // Nothing to go by is no estimate, and never zero.
    void refuses(TurnEstimate[] all, string why)
    {
        foreach (t; all) assert(t.status == "unestimated" && t.usd.isNull && t.reason.get == why);
    }

    const some = changes(seen(0.9), seen(0.8));
    refuses(allocate([turn(1, 100), ClusterTurn(2)], some, week), "missing token counts");
    refuses(allocate([turn(1, 100)], some, week, 1), "unrecorded turn");
    refuses(allocate([turn(1, 100)], some, Nullable!double.init), "no plan");
    refuses(allocate([turn(1, 100)], changes(Some.init, Some.init), week), "missing");
}

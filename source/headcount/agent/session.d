/**
 * What can be said about a session from outside it: whether its prompt cache is probably still held, and the
 * network its turns get. Both differ by vendor, so the backends answer; these are the shapes they answer in.
 */
module headcount.agent.session;

import std.datetime.systime : SysTime;
import std.typecons : Nullable;

import headcount.company.types : CodexSandbox;

/// Why a turn begins. A turn may have several causes; they are stored in this order.
enum WakeCause : string
{
    start = "start", /// the first turn of a new session
    addressed = "addressed", /// a notice addressed to the agent: a 1:1 message, a manager's mention, a decision asked or answered
    notice = "notice", /// any other notice
    typed = "typed", /// a person typed into the session
    announcement = "announcement", /// a broadcast that wakes idle recipients
    nudge = "nudge", /// the nudge to an agent idle with no reason given
    restartResume = "restart_resume", /// the host restarted mid-turn
    pauseResume = "pause_resume", /// resumed after a pause stopped the turn
    revival = "revival", /// a retired worker brought back
    handover = "handover", /// asked to hand over, or the session that takes a handover
    review = "review", /// a review round for a reviewer
    requeue = "requeue", /// input the host carried to the next turn
    switch_ = "switch", /// a change of model or account applied at the start of the turn
    cli = "cli", /// queued from the command line
    postTaskQuery = "post_task_query", /// a person talking to a finished worker's last session
    other = "other",
}

/// A stored list of causes. A missing or damaged one reads as empty, and a cause this server does not know as `other`.
WakeCause[] parseWake(string json)
{
    import std.traits : EnumMembers;
    import vibe.data.json : Json, parseJsonString;

    if (!json.length) return null;
    WakeCause[] causes;
    try
    {
        const list = parseJsonString(json);
        if (list.type != Json.Type.array) return null;
        foreach (entry; list)
        {
            auto cause = WakeCause.other;
            if (entry.type == Json.Type.string)
                static foreach (known; EnumMembers!WakeCause)
                    if (entry.get!string == cast(string) known) cause = known;
            causes ~= cause;
        }
    }
    catch (Exception) return null;
    return causes;
}

/// Several lists of causes as one, each cause once, as it is stored.
string mergeWake(const WakeCause[][] parts...)
{
    import std.algorithm : any, canFind, filter, map;
    import std.array : array;
    import std.traits : EnumMembers;
    import vibe.data.json : Json;

    return Json([EnumMembers!WakeCause].filter!(cause => parts.any!(part => part.canFind(cause))).map!(cause => Json(cast(string) cause)).array).toString;
}

unittest
{
    assert(mergeWake([WakeCause.review], [WakeCause.start, WakeCause.review]) == `["start","review"]` && mergeWake() == "[]");
    assert(parseWake(`["notice","made-up",3]`) == [WakeCause.notice, WakeCause.other, WakeCause.other] && parseWake("{broken") is null && parseWake(null) is null);
}

/// What one turn used. A figure the backend did not report is null, which is not zero.
struct TurnSpend
{
    Nullable!double cost_usd;
    Nullable!long tokens_in, tokens_out, cache_read, cache_write;
}

/// What a turn's model calls said of the prompt cache.
struct TurnCache
{
    Nullable!long cache_write_5m, cache_write_1h, first_cache_read, first_cache_write, context_tokens;
    Nullable!string last_call_at;
}

/**
 * A backend's running totals for a whole session, where it reports those and not each turn's own. The last
 * reading is kept with the session as its mark, and a turn's spend is the rise since.
 */
struct Totals
{
    Nullable!double cost;
    Nullable!long input, output, cache_read, cache_write;

    /// A reading worth using: not all zero. A result written by a crash or at startup may carry zeroes, which must never replace a real one.
    bool usable() const => cost.get(0) != 0 || input.get(0) || output.get(0) || cache_read.get(0) || cache_write.get(0);

    /// As a session keeps it.
    string stored() const
    {
        import vibe.data.json : Json;

        auto j = Json.emptyObject;
        if (!cost.isNull) j["cost"] = cost.get;
        if (!input.isNull) j["in"] = input.get;
        if (!output.isNull) j["out"] = output.get;
        if (!cache_read.isNull) j["cache_read"] = cache_read.get;
        if (!cache_write.isNull) j["cache_write"] = cache_write.get;
        return j.toString;
    }

    /// A mark a session kept; null when it kept none or it cannot be read.
    static Nullable!Totals read(string stored)
    {
        import vibe.data.json : Json, parseJsonString;

        if (!stored.length) return Nullable!Totals.init;
        try
        {
            const j = parseJsonString(stored);
            if (j.type != Json.Type.object) return Nullable!Totals.init;
            Nullable!long count(string name) => j[name].type == Json.Type.int_ || j[name].type == Json.Type.float_ ? Nullable!long(j[name].to!long) : Nullable!long.init;
            Totals t = {input: count("in"), output: count("out"), cache_read: count("cache_read"), cache_write: count("cache_write")};
            if (j["cost"].type == Json.Type.int_ || j["cost"].type == Json.Type.float_) t.cost = j["cost"].to!double;
            return Nullable!Totals(t);
        }
        catch (Exception) return Nullable!Totals.init;
    }
}

/**
 * One turn's spend from running totals: the rise since the mark. A total that fell means the count began
 * again, and then all of it is new. That is judged on the reading as a whole: if any figure fell, every
 * figure counts from zero, so that no field takes off a baseline from before. A session with no mark but
 * with cost on record is from before marks were kept: that cost is its baseline, and its tokens are unknown
 * for this one turn. Returns the spend and the mark to keep.
 */
TurnSpend turnSpend(Nullable!Totals totals, ref Nullable!Totals mark, double costSoFar)
{
    if (totals.isNull || !totals.get.usable) return TurnSpend.init;
    const now = totals.get;
    Totals known;
    if (!mark.isNull) known = mark.get;
    else if (costSoFar > 0) known.cost = costSoFar;
    else known = Totals(Nullable!double(0), Nullable!long(0), Nullable!long(0), Nullable!long(0), Nullable!long(0));
    bool fell(T)(Nullable!T a, Nullable!T b) => !a.isNull && !b.isNull && a.get < b.get;
    if (fell(now.cost, known.cost) || fell(now.input, known.input) || fell(now.output, known.output) || fell(now.cache_read, known.cache_read)
        || fell(now.cache_write, known.cache_write))
        known = Totals(Nullable!double(0), Nullable!long(0), Nullable!long(0), Nullable!long(0), Nullable!long(0));
    Nullable!T rise(T)(Nullable!T a, Nullable!T b) => a.isNull || b.isNull ? Nullable!T.init : Nullable!T(a.get - b.get);
    mark = totals;
    return TurnSpend(rise(now.cost, known.cost), rise(now.input, known.input), rise(now.output, known.output), rise(now.cache_read, known.cache_read),
        rise(now.cache_write, known.cache_write));
}

unittest
{
    Totals of(double cost, long input) => Totals(Nullable!double(cost), Nullable!long(input), Nullable!long(1), Nullable!long(0), Nullable!long(0));
    Nullable!Totals mark;
    // A first reading is all new; the next is the rise; a reading that fell counts from zero; zeroes are no reading.
    assert(turnSpend(Nullable!Totals(of(1, 100)), mark, 0) == TurnSpend(Nullable!double(1), Nullable!long(100), Nullable!long(1), Nullable!long(0), Nullable!long(0)));
    assert(turnSpend(Nullable!Totals(of(1.5, 160)), mark, 0).tokens_in.get == 60 && mark.get.input.get == 160);
    assert(turnSpend(Nullable!Totals(of(0.25, 40)), mark, 0).cost_usd.get == 0.25 && mark.get.input.get == 40);
    assert(turnSpend(Nullable!Totals(Totals.init), mark, 0) == TurnSpend.init && mark.get.input.get == 40);
    // A session with cost on record and no mark: the cost is its baseline and this turn's tokens are unknown.
    Nullable!Totals none;
    const old = turnSpend(Nullable!Totals(of(3, 500)), none, 2);
    assert(old.cost_usd.get == 1 && old.tokens_in.isNull);
    assert(Totals.read(of(3, 500).stored).get == of(3, 500) && Totals.read("{broken").isNull && Totals.read(null).isNull);
}

/// One finished turn as the spend ledger records it. A null count was not reported.
struct Turn
{
    Nullable!string runtime;
    string at; /// when the turn ended
    Nullable!string started_at, last_call_at;
    Nullable!long tokens_in, tokens_out, cache_read, cache_write, cache_write_5m, cache_write_1h, context_tokens;

    /**
     * Whether the turn reached the provider, and so refreshed or wrote the cache. A turn that failed before
     * any model call still has a row. Newer rows carry the call time; older ones are judged by their counts.
     */
    bool madeCall() const
    {
        return !last_call_at.isNull || (started_at.isNull && (tokens_in.get(0) > 0 || tokens_out.get(0) > 0 || cache_read.get(0) > 0 || cache_write.get(0) > 0));
    }

    /// When the provider last heard from the session in this turn.
    string anchor() const => last_call_at.get(at);

    /// The share of the turn's input that was read from cache, when all three counts were reported.
    Nullable!double hitRatio() const
    {
        const total = tokens_in.get(0) + cache_read.get(0) + cache_write.get(0);
        return !tokens_in.isNull && !cache_read.isNull && !cache_write.isNull && total > 0
            ? Nullable!double(cast(double) cache_read.get / total) : Nullable!double.init;
    }
}

enum WarmthState : string
{
    warm = "warm",
    cold = "cold",
    likelyWarm = "likely_warm", /// a guess, for a vendor that publishes no retention
    unknown = "unknown",
}

/// An estimate of a session's prompt cache. No vendor says whether a prefix is still held; this is inferred.
struct Warmth
{
    WarmthState state = WarmthState.unknown;
    string runtime;
    Nullable!string warm_until; /// only when the vendor's retention is known
    Nullable!long remaining_s; /// 0 when cold
    Nullable!string ttl; /// "5m" or "1h"
    Nullable!string ttl_basis; /// "observed" from the last cache writes, or "assumed" from the account kind
    Nullable!string last_call_at;
    Nullable!double last_hit_ratio;
    Nullable!long context_tokens; /// about what a cold resume reads again
    string note;
}

/// What the host and an agent's settings allow a session's shell.
struct Shell
{
    Nullable!CodexSandbox asked; /// the agent's own setting, else their role's, when either has one
    CodexSandbox host; /// the host's default
    bool networkAllowed = true; /// false when the operator turned network off for every confined shell

    bool fullAccess() const => asked.get(host) == CodexSandbox.full;
}

/// What an agent's settings let their sessions reach: their own, and their role's where they have none.
struct Access
{
    Nullable!bool network; /// null inherits the default, which is on
    bool own; /// the network setting is the agent's own
    Shell shell;

    /// Whose network setting it is, to be named to the agent.
    string whose() const => own ? "agent" : "role";
}

/// How a turn's network is limited.
enum Enforcement : string
{
    sandbox = "sandbox",
    webTools = "web-tools", /// only the vendor's own web tools are removed; shell commands keep the host's network
    none = "none",
}

/// The network a turn gets.
struct NetworkAccess
{
    Nullable!bool asked; /// the setting: null inherits the default, which is on
    bool on;
    Enforcement enforced;
    string label; /// one line for the worker card and the agent's turn notice
}

/// The time a stored timestamp names, for arithmetic.
package SysTime timeOf(string iso)
{
    import headcount.db : parseTime;

    return parseTime(iso).get;
}

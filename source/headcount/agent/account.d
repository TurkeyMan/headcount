/**
 * Accounts and what they last reported: identity, usage windows, model catalogue, and the holds placed on an
 * account that hit a usage limit. A reading is stored as JSON beside its account; `UsageReading` is that JSON's type.
 */
module headcount.agent.account;

import core.time : Duration, minutes;
import std.algorithm : all, any, canFind, filter, map, max;
import std.array : array;
import std.datetime : Clock, SysTime, UTC;
import std.typecons : Nullable;

import vibe.data.json : deserializeJson, parseJsonString, serializeToJsonString;
import vibe.data.serialization : embedNullable, optional, storedAs = name;

import headcount.company.types : AccountId;
import headcount.db : parseTime, timestamp;

/// How an account signs in.
enum AccountKind : string
{
    machine = "default", /// this machine's own sign-in
    profile = "config_dir", /// a separate profile directory, signed in to once by a person
    apiKey = "api_key_env", /// an API key held in an environment variable where the host runs
}

/// A registered sign-in or API key that sessions run on.
struct Account
{
    AccountId id;
    string name, provider;
    AccountKind kind;
    string value; /// a profile directory or the name of an environment variable, never a secret
    string note;
    Nullable!string usage_json, usage_at, default_model, disabled_at, disabled_reason, plan;
    Nullable!double plan_usd_month;
    Nullable!AccountId parent_account_id; /// set on a companion record: the record whose sign-in it shares

    bool disabled() const
    {
        return !disabled_at.isNull;
    }

    /// The last reading stored for this account; null when it has none.
    Nullable!UsageReading usage() const
    {
        if (usage_json.get("").length == 0) return Nullable!UsageReading.init;
        return Nullable!UsageReading(parsed(usage_json.get));
    }
}

// The reading a text holds. An account is looked up far more often than it is read anew, so the last texts are kept parsed.
private UsageReading parsed(string text)
{
    enum KEPT = 64;
    static UsageReading[string] kept;
    if (auto known = text in kept) return copyOf(*known);
    auto reading = deserializeJson!UsageReading(parseJsonString(text));
    if (kept.length >= KEPT) kept = null;
    kept[text] = reading;
    return copyOf(reading);
}

// A reading whose lists are its own, for a caller that changes it.
private UsageReading copyOf(UsageReading r)
{
    import std.traits : isAssociativeArray, isDynamicArray, isSomeString;

    static foreach (i, F; typeof(UsageReading.tupleof))
        static if ((isDynamicArray!F && !isSomeString!F) || isAssociativeArray!F) r.tupleof[i] = r.tupleof[i].dup;
    return r;
}

/// A subscription plan an account names, which prices its usage.
struct Plan
{
    string id, label;
    double usd_month;
    bool custom;
}

/// An account as shown to people and agents: where it points, how to sign it in, and its last reading.
struct AccountView
{
    AccountId id;
    string name, provider;
    AccountKind kind;
    string value, note;
    Nullable!string default_model;
    @embedNullable Nullable!string quota_bucket, parent_account; /// for a sign-in registered as several records
    bool runnable;
    @embedNullable Nullable!string no_runtime_reason;
    bool disabled;
    Nullable!string disabled_at, disabled_reason;
    string sign_in; /// the command a person runs to sign it in
    @embedNullable Nullable!Plan plan;
    Nullable!UsageReading usage;
}

enum long WEEK_MS = 7 * 86_400_000L;

/// One limit an account reports, such as its five-hour or weekly quota.
struct UsageWindow
{
    @optional @embedNullable Nullable!string key;
    @optional @embedNullable Nullable!long duration_ms;
    @optional string label;
    @optional Nullable!double used_pct;
    @optional Nullable!string resets_at;
    @optional @embedNullable Nullable!double utilization; /// Claude's enforcement value, absent in older readings

    /// Whether this is a limit over seven days.
    bool weekly() const
    {
        return duration_ms.get(0) == WEEK_MS;
    }

    /// The percentage used, when the window reports a usable one.
    Nullable!double used() const
    {
        return !used_pct.isNull && used_pct.get >= 0 && used_pct.get <= 100 ? used_pct : Nullable!double.init;
    }

    // Used up, and not yet reset at `at`. A window that names no reset time counts as not reset.
    private bool exhausted(SysTime at) const
    {
        return used.get(0) == 100 && !resetBy(at);
    }

    private bool resetBy(SysTime at) const
    {
        if (resets_at.isNull) return false;
        auto reset = parseTime(resets_at.get);
        return reset.isNull || reset.get <= at;
    }
}

/// A figure the account's credential cannot read, or that this kind of account does not have. Shown with its reason, never as zero.
struct MissingFigure
{
    string field; /// quota | credits | tokens
    string reason;
}

/// A combined model ID that the same catalogue also offers as a base model plus an effort level.
struct ModelAlias
{
    string model, effort;
}

/// One model an account offers.
struct Model
{
    string id;
    @optional @embedNullable Nullable!string name;
    @optional @storedAs("default") bool isDefault;
    @optional string[] effort_levels;
    @optional @embedNullable Nullable!string default_effort;
    @optional @embedNullable Nullable!ModelAlias alias_of;
}

/// Models that draw on one usage window.
struct QuotaGroup
{
    string key, name;
    @optional string[] models;
}

/// A probe that failed while an earlier successful reading is kept.
struct FailedProbe
{
    string at, error;
}

/// Sessions on an account wait until `until`.
/// A runtime's own notice, in place of a reply, that the account's quota ran out.
struct QuotaRefusal
{
    string reason;
    string until; /// when it said the quota returns; empty when it did not say
}

struct QuotaHold
{
    /// Which usage windows blocked the account, when known.
    struct Quota
    {
        @optional long since; /// milliseconds since the Unix epoch; only readings taken after this say anything about the hold
        @optional string[] keys;
        @optional bool provisional; /// set without a known reset time; a probe may extend it
        @optional bool unclassified; /// the runtime refused without saying which quota; no reading can lift it
    }

    string until;
    @optional string reason;
    @optional @embedNullable Nullable!Quota quota;

    private SysTime deadline() const
    {
        return parseTime(until).get(SysTime.min);
    }
}

/// What an account last reported about itself, with the holds placed on it.
struct UsageReading
{
    @optional bool ok;
    @optional string checked_at;
    @optional @embedNullable Nullable!string identity, plan, default_model, note, error;
    @optional UsageWindow[] windows;
    @optional MissingFigure[] unavailable, not_applicable;
    @optional Model[] models;
    @optional Nullable!string[string] model_first_seen; /// when each model was first listed; null for those there from the start
    @optional QuotaGroup[] quota_groups;
    @optional @embedNullable Nullable!string paused_until, paused_reason; /// the longest hold, for readers that know only one
    @optional QuotaHold[] quota_holds;
    // This additional limit constrains the retry, without changing ordinary model selection or plan estimates.
    @optional @embedNullable Nullable!UsageWindow seven_day_oauth_apps;
    @optional bool five_hour_absent; /// this Claude report omitted the window or returned null
    @optional bool retry_capacity; /// Claude supplied intact plan limits with paid extra usage explicitly off
    @optional @embedNullable Nullable!FailedProbe failed_probe;

    string toJson() const
    {
        return serializeToJsonString(this);
    }

    Nullable!SysTime checked() const
    {
        return parseTime(checked_at);
    }

    bool lists(string model) const
    {
        return models.any!(m => m.id == model);
    }

    /// The model sessions get when nothing names one, as far as the reading says.
    Nullable!string defaultModel() const
    {
        if (!default_model.isNull && lists(default_model.get)) return default_model;
        foreach (m; models)
            if (m.isDefault) return Nullable!string(m.id);
        return Nullable!string.init;
    }

    /// The holds that have not passed yet. Older readings stored a single hold as `paused_until`.
    QuotaHold[] holds(SysTime at = Clock.currTime(UTC())) const
    {
        if (!quota_holds.length && paused_until.get("").length)
            return [QuotaHold(paused_until.get, paused_reason.get("usage limit reached"))].filter!(h => h.deadline > at).array;
        return quota_holds.filter!(h => h.deadline > at).map!(h => cast(QuotaHold) h).array;
    }

    /// Replace the holds. The longest is also stored on its own, as the deadline dispatch and the UI show.
    void setHolds(QuotaHold[] holds)
    {
        quota_holds = holds;
        auto last = longest(holds);
        paused_until = last.isNull ? Nullable!string.init : Nullable!string(last.get.until);
        paused_reason = last.isNull ? Nullable!string.init : Nullable!string(last.get.reason);
    }

    /// The windows this reading reports as used up and not yet reset.
    string[] exhaustedKeys(SysTime at) const
    {
        import headcount.agent : perModelWindow;

        return ok ? windows.filter!(w => !w.key.isNull && w.exhausted(at) && !perModelWindow(w.key.get)).map!(w => w.key.get.idup).array : null;
    }
}

/// The hold that ends last.
Nullable!QuotaHold longest(const QuotaHold[] holds)
{
    Nullable!QuotaHold last;
    foreach (hold; holds)
        if (last.isNull || hold.deadline > last.get.deadline) last = cast(QuotaHold) hold;
    return last;
}

/// A reading older than this is not trusted to choose or release an account.
enum Duration USAGE_MAX_AGE = 15.minutes;

/**
 * A hold in the light of a newer reading of the quota that blocked it: null when the hold is over, otherwise the
 * hold to keep. `previous` is the reading the account had before.
 */
Nullable!QuotaHold reconcile(QuotaHold hold, Nullable!UsageReading previous, const UsageReading reading, SysTime at = Clock.currTime(UTC()))
{
    import headcount.agent : perModelWindow;

    if (hold.deadline <= at) return Nullable!QuotaHold.init;
    if (!hold.quota.isNull && hold.quota.get.unclassified) return Nullable!QuotaHold(hold);

    // Only a fresh, successful reading newer than both the hold and the last reading says anything.
    auto checked = reading.checked;
    const since = hold.quota.isNull ? SysTime.min : SysTime.fromUnixTime(hold.quota.get.since / 1000, UTC());
    if (!reading.ok || checked.isNull || checked.get > at || at - checked.get > USAGE_MAX_AGE || checked.get <= since
        || (!previous.isNull && !previous.get.checked.isNull && checked.get <= previous.get.checked.get)) return Nullable!QuotaHold(hold);

    bool freed(string key)
    {
        return reading.windows.any!(w => w.key.get("") == key && !w.used.isNull && w.used.get < 100 && !w.resetBy(checked.get));
    }

    auto blocking = !hold.quota.isNull && hold.quota.get.keys.length ? hold.quota.get.keys
        : previous.isNull ? null : previous.get.exhaustedKeys(at);
    if (blocking.length && blocking.all!(key => freed(key))) return Nullable!QuotaHold.init;

    auto exhausted = reading.windows.filter!(w => !w.key.isNull && !w.used.isNull && w.exhausted(at)).array;
    if (!blocking.length) blocking = exhausted.filter!(w => !perModelWindow(w.key.get)).map!(w => w.key.get.idup).array;
    if (!blocking.length) return Nullable!QuotaHold(hold);

    auto quota = hold.quota.get(QuotaHold.Quota.init);
    quota.keys = blocking;
    // A runtime that gave no reset time got a short hold; it is extended to the reset the probe now reports.
    if (quota.provisional)
    {
        auto until = hold.deadline;
        foreach (w; exhausted)
            if (blocking.canFind(w.key.get) && !w.resets_at.isNull && !parseTime(w.resets_at.get).isNull) until = max(until, parseTime(w.resets_at.get).get);
        hold.until = until.timestamp;
    }
    hold.quota = quota;
    return Nullable!QuotaHold(hold);
}

unittest
{
    import core.time : hours, msecs, seconds;

    const at = parseTime("2026-12-19T17:36:31.221Z").get;
    const soon = (at + 1.hours).timestamp, later = (at + 2.hours).timestamp, past = (at - 1.msecs).timestamp;

    UsageReading parse(string json)
    {
        return deserializeJson!UsageReading(parseJsonString(json));
    }

    // What a caller does to an account's reading stays with that caller.
    Account read;
    read.usage_json = `{"ok":true,"windows":[{"label":"Week","used_pct":10}],"model_first_seen":{"a":null}}`;
    auto mine = read.usage.get;
    mine.windows[0].label = "Changed";
    mine.model_first_seen["b"] = "now";
    assert(read.usage.get.windows[0].label == "Week" && read.usage.get.model_first_seen.length == 1);

    // A reading round-trips, absent parts stay absent, and fields this version does not know are ignored.
    auto stored = parse(`{"ok":true,"checked_at":"` ~ past ~ `","future_field":1,"default_model":"b",
        "windows":[{"key":"w","label":"Weekly","used_pct":100,"resets_at":"` ~ later ~ `"},{"label":"Credits","used_pct":null,"resets_at":null}],
        "models":[{"id":"a","default":true,"effort_levels":["low"]},{"id":"b"}],"model_first_seen":{"a":null,"b":"` ~ past ~ `"}}`);
    assert(stored.ok && stored.windows[0].used.get == 100 && stored.windows[1].used.isNull && stored.models[0].isDefault);
    assert(stored.model_first_seen["a"].isNull && stored.model_first_seen["b"].get == past && stored.defaultModel.get == "b");
    auto text = stored.toJson;
    assert(parse(text) == stored && !text.canFind("identity") && !text.canFind("paused_until") && text.canFind(`"default":true`));
    stored.default_model.nullify();
    assert(stored.defaultModel.get == "a" && stored.lists("b") && !stored.lists("c"));

    // Holds: the stored list, or the single hold older readings kept; passed holds are dropped.
    auto held = parse(`{"quota_holds":[{"until":"` ~ soon ~ `","reason":"a","quota":{"since":5,"keys":["k"],"provisional":true}},{"until":"` ~ past ~ `","reason":"old"}]}`);
    assert(held.holds(at).length == 1 && held.holds(at)[0].quota.get.keys == ["k"] && held.holds(at)[0].quota.get.provisional);
    assert(parse(`{"paused_until":"` ~ soon ~ `"}`).holds(at)[0].reason == "usage limit reached");
    assert(parse(`{"paused_until":"` ~ past ~ `"}`).holds(at).length == 0 && UsageReading.init.holds(at).length == 0);

    UsageReading pausing;
    pausing.setHolds([QuotaHold(soon, "five-hour"), QuotaHold(later, "weekly")]);
    assert(pausing.paused_until.get == later && pausing.paused_reason.get == "weekly" && pausing.quota_holds.length == 2);
    pausing.setHolds(null);
    assert(pausing.paused_until.isNull && pausing.toJson == UsageReading.init.toJson);

    UsageReading reading(Duration age, string windows)
    {
        return parse(`{"ok":true,"checked_at":"` ~ (at - age).timestamp ~ `","windows":` ~ windows ~ `}`);
    }

    auto full = reading(1.minutes, `[{"key":"w","used_pct":100,"resets_at":"` ~ later ~ `"},{"key":"x","used_pct":40,"resets_at":null},{"used_pct":100},{"key":"bad","used_pct":101}]`);
    assert(full.exhaustedKeys(at) == ["w"] && UsageReading.init.exhaustedKeys(at).length == 0);

    auto hold = QuotaHold(soon, "limit");
    auto none = Nullable!UsageReading.init;
    // A hold whose time has come is over; a stale, failed or older reading leaves it alone.
    assert(reconcile(QuotaHold(past, "x"), none, full, at).isNull);
    assert(reconcile(hold, none, reading(16.minutes, "[]"), at).get == hold);
    assert(reconcile(hold, none, parse(`{"ok":false}`), at).get == hold);
    assert(reconcile(hold, Nullable!UsageReading(full), reading(2.minutes, "[]"), at).get == hold);
    // A newer reading showing the blocking window below its limit lifts the hold.
    auto freed = reading(1.seconds, `[{"key":"w","used_pct":12,"resets_at":"` ~ later ~ `"}]`);
    assert(reconcile(hold, Nullable!UsageReading(full), freed, at).isNull);
    // Still exhausted: the hold stays and now names its window; a provisional one is extended to the reported reset.
    auto still = reading(1.seconds, `[{"key":"w","used_pct":100,"resets_at":"` ~ later ~ `"}]`);
    auto kept = reconcile(hold, none, still, at).get;
    assert(kept.until == soon && kept.quota.get.keys == ["w"]);
    auto provisional = QuotaHold(soon, "limit", Nullable!(QuotaHold.Quota)(QuotaHold.Quota(0, null, true)));
    assert(reconcile(provisional, none, still, at).get.until == later);
    // A reading from before the hold was set says nothing about it.
    auto recent = QuotaHold(soon, "limit", Nullable!(QuotaHold.Quota)(QuotaHold.Quota(at.toUnixTime!long * 1000, ["w"])));
    assert(reconcile(recent, none, freed, at).get.until == soon);

    Account a;
    assert(a.usage.isNull && !a.disabled);
    a.usage_json = text;
    assert(a.usage.get.ok);
}

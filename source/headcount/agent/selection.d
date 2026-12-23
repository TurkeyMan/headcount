/**
 * Choosing the account and model a new session runs on.
 *
 * Each candidate is an account paired with a model. Those whose last reading shows a usable weekly limit are
 * ranked by how fast that limit is being used against how much of its week has passed; the slowest wins. The
 * rest are a fallback, ordered by how many sessions each account already runs. Readings are observations of a
 * provider's own percentages: they say nothing of dollars, and two accounts' percentages are not the same credit.
 */
module headcount.agent.selection;

import core.time : days, hours;
import std.algorithm : any, canFind, filter, map, max, maxElement, min, sort;
import std.array : array, join;
import std.datetime.systime : SysTime;
import std.format : format;
import std.typecons : Nullable;

import headcount.agent;
import headcount.db : parseTime, timestamp;

/// What a role offers its workers: a model on one account, a model on any account (zero account), or an account's own default (empty model).
struct Offer
{
    typeof(Account.id) account;
    string model;
}

/// One weekly limit as it bears on a candidate.
struct WeekUse
{
    string key;
    double used_pct;
    Nullable!string resets_at;
    double elapsed; /// how much of the week has passed, 0 to 1
    double pace; /// use against time passed; 1 is on course to use it all
    double target; /// the use aimed for by now, 0 to 1
    double bias, score;
}

enum Compatibility : string
{
    reported = "reported", /// the account lists the model
    unknown = "unknown",
}

enum QuotaKnowledge : string
{
    known = "known",
    unknown = "unknown",
}

/// An account and model that could run the session.
struct Candidate
{
    Account account;
    Nullable!string model; /// null leaves the model to the provider
    long order; /// the offer's place in the role's list
    Compatibility compatibility;
    QuotaKnowledge quota;
    string note;
    Nullable!double used_pct;
    Nullable!string resets_at, checked_at;
    long active; /// live sessions on the account
    Nullable!double pace, score;
    WeekUse[] weekly;
}

/// A pair that was passed over, and why.
struct Excluded
{
    string account;
    Nullable!string model;
    string reason;
}

/// A pair that was ranked.
struct Considered
{
    string account;
    Nullable!string model;
    QuotaKnowledge quota;
    Nullable!double pace, score;
    string note;
}

struct Selection
{
    Nullable!Candidate choice;
    string reason;
    Excluded[] excluded;
    Considered[] considered;
    bool explicit; /// the person's own pair, used as chosen
}

/// The end of a limit's week aims higher: 80% until two days before its reset, 90% a day before, 100% at the reset.
enum WEEKLY_TARGET_RAMP_HOURS = 48, WEEKLY_TARGET_FINAL_HOURS = 24;

private struct Bias
{
    double target, bias;
}

// How far a limit's use is from the use aimed for with `hoursLeft` to its reset. Over target costs; well under it, late in the week, is preferred.
private Bias weeklyBias(double used, double hoursLeft)
{
    static double clamp(double fraction) => max(0.0, min(1.0, fraction));
    const approach = clamp((WEEKLY_TARGET_RAMP_HOURS - hoursLeft) / (WEEKLY_TARGET_RAMP_HOURS - WEEKLY_TARGET_FINAL_HOURS));
    const finalDay = clamp((WEEKLY_TARGET_FINAL_HOURS - hoursLeft) / WEEKLY_TARGET_FINAL_HOURS);
    const target = 0.80 + 0.10 * approach + 0.10 * finalDay;
    return Bias(target, 2.5 * max(0.0, used - target) - 0.30 * approach * clamp(max(0.0, target - used) / 0.20));
}

/// An account's stored reading; null when it has none or it cannot be read.
Nullable!UsageReading reading(const Account a)
{
    try return a.usage;
    catch (Exception) return Nullable!UsageReading.init;
}

/// A reading taken within `USAGE_MAX_AGE` of `at`, successful or not: the only kind that proves anything about a pair someone chose.
Nullable!UsageReading freshReading(const Account a, SysTime at)
{
    auto u = reading(a);
    if (u.isNull) return u;
    const checked = u.get.checked;
    return !checked.isNull && checked.get <= at && at - checked.get <= USAGE_MAX_AGE ? u : Nullable!UsageReading.init;
}

/// The first used-up window that keeps this model off this account. With `unresetAt`, only one whose reset has not passed by then.
Nullable!UsageWindow exhaustedWindow(const Account a, string model, Nullable!SysTime unresetAt = Nullable!SysTime.init)
{
    auto u = reading(a);
    if (u.isNull) return Nullable!UsageWindow.init;
    auto backend = backendOf(a);
    foreach (w; u.get.windows)
    {
        if (w.used_pct.isNull || !(w.used_pct.get >= 100) || !backend.guards(u.get, w.key.get(""), model)) continue;
        if (!unresetAt.isNull && !w.resets_at.isNull)
        {
            const reset = parseTime(w.resets_at.get);
            if (reset.isNull || reset.get <= unresetAt.get) continue;
        }
        return Nullable!UsageWindow(w);
    }
    return Nullable!UsageWindow.init;
}

/// Used-up quota a session on a chosen pair waits for: a window at 100% in a fresh, successful reading, not yet reset. An old or failed reading holds nothing.
Nullable!UsageWindow knownExhaustion(const Account a, string model, SysTime at)
{
    auto fresh = freshReading(a, at);
    return fresh.isNull || !fresh.get.ok ? Nullable!UsageWindow.init : exhaustedWindow(a, model, Nullable!SysTime(at));
}

private string number(double n) => format("%.15g", n);

/**
 * Rank every account against every offer and choose. `active` counts the live sessions on each account.
 * With `requireAvailable`, an account whose last reading failed or lists no models is passed over.
 */
Selection select(const Offer[] offers, const Account[] accounts, const long[typeof(Account.id)] active, SysTime at, bool requireAvailable = false)
{
    Selection s;
    Candidate[] candidates;
    typeof(Account.id)[] unrunnable;
    foreach (account; accounts)
        foreach (order, offer; offers)
        {
            if (offer.account && offer.account != account.id) continue;
            auto backend = backendOf(account);
            auto usage = reading(account);
            auto u = usage.get(UsageReading.init);
            const model = offer.model.length ? Nullable!string(offer.model) : offer.account ? backend.modelWhenUnnamed(account, usage) : Nullable!string.init;
            const named = model.get("");

            // An account no runtime can run is never a candidate. Said once for the account.
            const why = noRuntimeReason(account);
            if (why.length)
            {
                if (!unrunnable.canFind(account.id)) s.excluded ~= Excluded(account.name, Nullable!string.init, why);
                unrunnable ~= account.id;
                continue;
            }
            if (named.length && !backend.offers(account, named, usage)) continue;
            if (!named.length && !account.parent_account_id.isNull) continue;
            // A model named without an account means its own vendor's runtime, not another vendor's catalogue that happens to list it.
            if (!offer.account && backend.catalogueKeyed && !backend.claims(offer.model)) continue;

            void reject(string reason)
            {
                s.excluded ~= Excluded(account.name, model, reason);
            }

            if (account.disabled)
            {
                reject("account disabled" ~ (account.disabled_reason.get("").length ? ": " ~ account.disabled_reason.get : ""));
                continue;
            }
            const hold = backend.applicable(u.holds(at), named);
            if (!hold.isNull)
            {
                reject("account held until " ~ hold.get.until);
                continue;
            }
            const spent = exhaustedWindow(account, named);
            if (!spent.isNull)
            {
                const key = spent.get.key.get("");
                reject("observed exhausted quota" ~ (backend.windowFamily(key).isNull ? "" : " (" ~ key ~ (named.length ? "" : " may apply to the provider default") ~ ")")
                    ~ "; refresh usage before automatic selection");
                continue;
            }
            const reported = u.models.length > 0;
            const checked = u.checked;
            const fresh = u.ok && !checked.isNull && checked.get <= at && at - checked.get <= USAGE_MAX_AGE;
            if (requireAvailable && (!u.ok || !reported))
            {
                reject(!usage.isNull && !u.ok && (u.checked_at.length || !u.error.isNull) ? "account unavailable: " ~ (u.error.get("").length ? u.error.get : "last refresh failed")
                        : !u.ok ? "account availability has not been confirmed" : "model availability unreported");
                continue;
            }
            if (named.length && reported && !u.lists(named))
            {
                reject("reported model list excludes this model");
                continue;
            }

            string note = "fresh observed quota";
            bool known = true;
            bool unusable(const UsageWindow w)
            {
                if (w.used.isNull) return true;
                if (w.duration_ms.isNull ? !backend.undated(w.key.get("")) : w.duration_ms.get <= 0) return true;
                if (w.resets_at.isNull) return false;
                const reset = parseTime(w.resets_at.get);
                return reset.isNull || reset.get <= at;
            }

            if (!fresh)
            {
                known = false;
                note = "usage missing, failed or stale";
            }
            else if (!u.windows.length || u.windows.any!(w => unusable(w)))
            {
                known = false;
                note = "quota windows missing, invalid or expired";
            }
            // Without a reported model list, neither that the model runs here nor its quota is shown.
            if (!reported)
            {
                known = false;
                note ~= "; model availability unreported";
            }
            auto limits = backend.weeklyLimits(u, named);
            if (limits.unclear.length)
            {
                known = false;
                note = limits.unclear;
            }
            if (!limits.windows.length)
            {
                known = false;
                note = "applicable weekly quota is unreported";
            }
            WeekUse[] uses;
            foreach (w; limits.windows)
            {
                const used = w.used_pct.get(0);
                // An untouched limit with no reset time has no cycle to pace yet.
                if (backend.untouchedHasNoReset && used == 0 && w.resets_at.isNull)
                {
                    uses ~= WeekUse(w.key.get(""), 0, Nullable!string.init, 0, 0, 0.8, 0, 0);
                    continue;
                }
                const reset = parseTime(w.resets_at.get(""));
                // A reading from before the cycle began says nothing of use within it.
                if (reset.isNull || reset.get <= at || reset.get > at + 7.days || checked.isNull || checked.get < reset.get - 7.days || checked.get >= reset.get)
                {
                    known = false;
                    note = "weekly reset or sample cycle is invalid";
                    continue;
                }
                const elapsed = max(0.0, min(1.0, cast(double)(at - (reset.get - 7.days)).total!"msecs" / WEEK_MS));
                const pace = used / 100 / max(elapsed, 1.0 / 168);
                const bias = weeklyBias(used / 100, cast(double)(reset.get - at).total!"msecs" / 3_600_000);
                uses ~= WeekUse(w.key.get(""), used, w.resets_at, elapsed, pace, bias.target, bias.bias, pace + bias.bias);
            }

            Candidate c = {account: cast(Account) account, model: model, order: order, compatibility: reported && named.length ? Compatibility.reported : Compatibility.unknown,
                quota: known ? QuotaKnowledge.known : QuotaKnowledge.unknown, note: note, checked_at: checked.isNull ? Nullable!string.init : Nullable!string(checked.get.timestamp),
                active: active.get(account.id, 0)};
            if (known)
            {
                c.used_pct = uses.map!(w => w.used_pct).maxElement;
                auto resets = uses.filter!(w => !w.resets_at.isNull).map!(w => w.resets_at.get).array.sort;
                if (!resets.empty) c.resets_at = resets.front;
                c.pace = uses.map!(w => w.pace).maxElement;
                c.score = uses.map!(w => w.score).maxElement;
                c.weekly = uses;
            }
            candidates ~= c;
        }

    auto known = candidates.filter!(c => c.quota == QuotaKnowledge.known).array;
    auto pool = known.length ? known : candidates;
    static SysTime resetOf(const Candidate c) => c.resets_at.isNull ? SysTime.max : parseTime(c.resets_at.get).get(SysTime.max);
    const ranked = known.length > 0;
    pool.sort!((a, b) {
        if (ranked && a.score.get != b.score.get) return a.score.get < b.score.get;
        if (ranked && resetOf(a) != resetOf(b)) return resetOf(a) < resetOf(b);
        if (a.active != b.active) return a.active < b.active;
        if (a.account.id != b.account.id) return a.account.id < b.account.id;
        return a.order < b.order;
    });
    // A candidate of unknown quota loses to any of known quota: say so.
    if (ranked)
        foreach (c; candidates)
            if (c.quota == QuotaKnowledge.unknown) s.excluded ~= Excluded(c.account.name, c.model, "quota unknown (" ~ c.note ~ "); ranked behind known-quota candidates");
    s.considered = pool.map!(c => Considered(c.account.name, c.model, c.quota, c.pace, c.score, c.note)).array;
    if (!pool.length)
    {
        s.reason = "No eligible account/model pair";
        return s;
    }
    const choice = pool[0];
    s.choice = pool[0];
    s.reason = choice.quota == QuotaKnowledge.known
        ? format("Weekly cycle pace %.4f. Adjusted score %.4f (lower is preferred). ", choice.pace.get, choice.score.get)
            ~ choice.weekly.map!(w => w.resets_at.isNull ? w.key ~ ": 0% used, reset unreported"
                    : format("%s: %s%% used / %.2f%% cycle elapsed, target %.1f%%, bias %s%.4f, reset %s", w.key, number(w.used_pct), w.elapsed * 100, w.target * 100,
                        w.bias >= 0 ? "+" : "", w.bias, w.resets_at.get)).join("; ")
            ~ ". Uses the highest adjusted window score. One-hour elapsed floor. Earlier weekly reset, live sessions and stable order break ties. Percentages are not comparable absolute credits"
        : "Usage unknown: " ~ choice.note ~ "; deterministic fallback by live sessions and stable order";
    return s;
}

unittest
{
    import core.time : minutes;
    import std.algorithm : startsWith;
    import std.datetime.systime : Clock;
    import std.datetime.timezone : UTC;

    alias AccountId = typeof(Account.id);
    const at = Clock.currTime(UTC());
    const reset = (at + 1.hours).timestamp;
    enum MODEL = "gpt-6.1-sol", OPUS = "claude-opus-5-5";

    static UsageWindow window(string key, double pct, long minutesLong, string resetsAt)
    {
        return UsageWindow(Nullable!string(key), Nullable!long(minutesLong * 60_000), key, Nullable!double(pct), Nullable!string(resetsAt));
    }

    UsageReading usage(double pct, string id = MODEL)
    {
        UsageReading u;
        u.ok = true;
        u.checked_at = at.timestamp;
        u.models = [Model(id)];
        u.default_model = id;
        u.windows = [window("five-hour", pct, 300, reset), window(id == OPUS ? "claude:seven_day" : "codex:codex:secondary:10080", pct, 10_080, reset)];
        return u;
    }

    Account account(long id, string name, string provider, UsageReading u)
    {
        Account a;
        a.id = AccountId(id);
        a.name = name;
        a.provider = provider;
        a.kind = AccountKind.machine;
        a.usage_json = u.toJson;
        return a;
    }

    Account withUsage(Account a, UsageReading u)
    {
        a.usage_json = u.toJson;
        return a;
    }

    const a = account(1, "a", "codex", usage(20)), b = account(2, "b", "codex", usage(60)), c = account(3, "c", "claude", usage(40, OPUS));
    long[AccountId] nobody;
    Selection pick(const Account[] accounts, string[] models = [MODEL]) => select(models.map!(m => Offer(AccountId.init, m)).array, accounts, nobody, at);

    // The slower weekly pace wins, across providers; a model no account offers selects nothing.
    assert(pick([a, b]).choice.get.account.id == a.id && pick([b, c], [MODEL, OPUS]).choice.get.account.id == c.id);
    assert(pick([a], [OPUS]).choice.isNull && pick([a], ["gpt-does-not-exist"]).choice.isNull);
    assert(pick([a, b]).reason.startsWith("Weekly cycle pace ") && pick([a, b]).choice.get.weekly.length == 1 && pick([a], [OPUS]).reason == "No eligible account/model pair");

    // Used up, or held: passed over, with the reason.
    auto spent = pick([withUsage(a, usage(100))]);
    assert(spent.choice.isNull && spent.excluded[0].reason == "observed exhausted quota; refresh usage before automatic selection");
    auto held = usage(20);
    held.paused_until = reset;
    assert(pick([withUsage(a, held)]).choice.isNull && pick([withUsage(a, held)]).excluded[0].reason == "account held until " ~ reset);

    // A reading that is missing, old, failed or without usable windows leaves the quota unknown; the account is still a fallback.
    auto old = usage(20), failed = usage(20), bare = usage(20), negative = usage(20);
    old.checked_at = "2001-01-01T00:00:00.000Z";
    failed.ok = false;
    bare.windows = null;
    negative.windows = [window("five-hour", -1, 300, reset)];
    Account unread = a;
    unread.usage_json = Nullable!string.init;
    Account garbled = a;
    garbled.usage_json = "{invalid";
    foreach (doubtful; [unread, garbled, withUsage(a, old), withUsage(a, failed), withUsage(a, bare), withUsage(a, negative)])
    {
        const chosen = pick([doubtful]);
        assert(chosen.choice.get.quota == QuotaKnowledge.unknown && chosen.reason.startsWith("Usage unknown") && chosen.choice.get.used_pct.isNull);
    }
    // An old reading of a used-up limit is not free quota.
    auto oldSpent = usage(100);
    oldSpent.checked_at = "2001-01-01T00:00:00.000Z";
    assert(pick([withUsage(a, oldSpent)]).choice.isNull);
    auto unlisted = usage(20);
    unlisted.models = null;
    assert(pick([withUsage(a, unlisted)]).choice.get.compatibility == Compatibility.unknown);

    // A weekly window the backend cannot identify stays unknown, and loses to a known one.
    auto other = usage(1);
    other.windows = [UsageWindow(Nullable!string.init, Nullable!long(WEEK_MS), "", Nullable!double(1), Nullable!string(reset))];
    assert(pick([withUsage(a, other)]).choice.get.quota == QuotaKnowledge.unknown);
    auto mixed = pick([withUsage(a, other), b]);
    assert(mixed.choice.get.account.id == b.id && mixed.excluded.any!(x => x.account == "a" && x.reason.startsWith("quota unknown (")));

    // Equal use: the earlier reset wins. Equal in everything: the account with fewer live sessions.
    auto early = usage(60);
    early.windows = [window("codex:codex:secondary:10080", 60, 10_080, (at + 1.minutes).timestamp)];
    assert(pick([withUsage(a, early), b]).choice.get.account.id == a.id);
    assert(select([Offer(AccountId.init, MODEL)], [a, withUsage(b, usage(20))], [a.id: 2L], at).choice.get.account.id == b.id);

    // With availability required, an unread account is passed over.
    auto strict = select([Offer(AccountId.init, MODEL)], [unread], nobody, at, true);
    assert(strict.choice.isNull && strict.excluded[0].reason == "account availability has not been confirmed");
    assert(select([Offer(AccountId.init, MODEL)], [withUsage(a, failed)], nobody, at, true).excluded[0].reason == "account unavailable: last refresh failed");

    // An offer of an account alone leaves the model to the provider; an offer on another account is not this one's.
    auto byAccount = select([Offer(a.id, "")], [a, b], nobody, at);
    assert(byAccount.choice.get.account.id == a.id && byAccount.choice.get.model.isNull && byAccount.considered.length == 1);

    // The weekly target rises over the last two days, and use over it costs.
    assert(weeklyBias(0.5, 100).target == 0.80 && weeklyBias(0.5, 100).bias == 0 && weeklyBias(0.95, 0).target == 1.0);
    assert(weeklyBias(0.9, 100).bias > 0.24 && weeklyBias(0.5, 12).bias < 0);

    // Claude: the Opus limit counts Opus alone, and a family's limit is weekly when it resets with the account's.
    auto opusLimit = usage(10, OPUS);
    opusLimit.windows ~= window("claude:seven_day_opus", 90, 10_080, reset);
    opusLimit.models ~= Model("claude-sonnet-5-5");
    auto onOpus = pick([withUsage(c, opusLimit)], [OPUS]), onSonnet = pick([withUsage(c, opusLimit)], ["claude-sonnet-5-5"]);
    assert(onOpus.choice.get.weekly.length == 2 && onOpus.choice.get.used_pct.get == 90 && onSonnet.choice.get.weekly.length == 1 && onSonnet.choice.get.used_pct.get == 10);
    auto family = usage(10, "claude-fable-5-2");
    family.windows = [window("claude:seven_day", 10, 10_080, reset), UsageWindow(Nullable!string("claude:model:Fable"), Nullable!long.init, "Fable", Nullable!double(70), Nullable!string(reset))];
    assert(pick([withUsage(c, family)], ["claude-fable-5-2"]).choice.get.used_pct.get == 70);
    family.windows[1].resets_at = (at + 3.hours).timestamp;
    assert(pick([withUsage(c, family)], ["claude-fable-5-2"]).choice.get.note == "model-scoped quota claude:model:Fable has no identifiable weekly cycle");
    family.windows[1].used_pct = 100;
    auto familySpent = pick([withUsage(c, family)], ["claude-fable-5-2"]);
    assert(familySpent.choice.isNull && familySpent.excluded[0].reason == "observed exhausted quota (claude:model:Fable); refresh usage before automatic selection");

    // What a chosen pair waits for: a used-up window in a fresh reading only.
    assert(!knownExhaustion(withUsage(a, usage(100)), MODEL, at).isNull && knownExhaustion(withUsage(a, oldSpent), MODEL, at).isNull && knownExhaustion(a, MODEL, at).isNull);
    assert(!freshReading(a, at).isNull && freshReading(withUsage(a, old), at).isNull && freshReading(unread, at).isNull);
}

/**
 * The history of each account's usage windows: one sample per reading, and a reset wherever a window's usage fell
 * or its schedule moved on. A reset that comes before its scheduled time means quota went unused and more is
 * available now. Nothing here calls a provider.
 */
module headcount.agent.history;

import core.time : Duration, days, minutes, msecs;
import std.algorithm : canFind, max;
import std.datetime : SysTime;
import std.typecons : Nullable;

import headcount.agent.account : Account, UsageReading;
import headcount.company.types : AccountId, UsageResetId;
import headcount.db : DB, now, P, parseTime, timestamp;

/// Samples older than this are dropped, except the latest of each window. Resets are kept for good.
enum Duration SAMPLE_RETENTION = 30.days;

/// A window whose quota reset before it was due.
struct EarlyReset
{
    UsageResetId id;
    string window_key, label;
    double previous_used_pct, used_pct;
    string previous_sampled_at, detected_at;
    Nullable!string resets_at;
}

private struct Sample
{
    long id;
    double used_pct;
    Nullable!string resets_at;
    string sampled_at, source, period_started_at;
}

private struct Reset
{
    UsageResetId id;
    Nullable!string resets_at;
    string detected_at;
    bool awaiting_drop, awaiting_schedule;
}

/// Record a successful reading's windows. Returns the resets it shows to have come early.
EarlyReset[] recordUsage(DB db, const Account a, const UsageReading reading)
{
    import vibe.data.json : Json;
    import headcount.company.types : jsStringify;

    if (!reading.ok) return null;
    const checked = reading.checked;
    const at = checked.isNull ? now() : checked.get.timestamp;
    const atTime = parseTime(at).get;
    // Repointing an account or changing its sign-in starts a new baseline. Written as the Node server writes it, so the two agree on existing rows.
    const source = jsStringify(Json([Json(a.provider), Json(cast(string) a.kind), Json(a.value),
        reading.identity.isNull ? Json(null) : Json(reading.identity.get)]));

    EarlyReset[] early;
    string[] seen;
    foreach (w; reading.windows)
    {
        if (w.used.isNull) continue;
        const used = w.used.get, key = w.key.get(a.provider ~ ":" ~ w.label);
        if (seen.canFind(key)) continue;
        seen ~= key;
        const resetTime = w.resets_at.isNull ? Nullable!SysTime.init : parseTime(w.resets_at.get);
        const reset = resetTime.isNull ? Nullable!string.init : Nullable!string(resetTime.get.timestamp);
        const duration = w.duration_ms.get(0) > 0 ? w.duration_ms : Nullable!long.init;

        auto prev = db.one!Sample("SELECT * FROM usage_samples WHERE account_id=? AND window_key=? ORDER BY id DESC LIMIT 1", a.id, key);
        // A late or replayed observation says nothing new.
        if (!prev.isNull && at <= prev.get.sampled_at) continue;
        string periodStart = at;
        if (!prev.isNull && prev.get.source == source)
        {
            const p = prev.get;
            periodStart = p.period_started_at;
            const prevReset = p.resets_at.isNull ? Nullable!SysTime.init : parseTime(p.resets_at.get);
            const dropped = p.used_pct - used >= 1;
            const moved = !prevReset.isNull && !resetTime.isNull
                && resetTime.get - prevReset.get > max(1.minutes, duration.get(0).msecs / 2);

            // Providers can publish the percentage and the new schedule in separate polls. Two halves seen close together are one reset.
            auto pending = db.one!Reset("SELECT * FROM usage_resets WHERE account_id=? AND window_key=? ORDER BY id DESC LIMIT 1", a.id, key);
            const nearby = !pending.isNull && pending.get.detected_at >= periodStart && atTime - parseTime(pending.get.detected_at).get <= 30.minutes;
            const completesSchedule = dropped && !moved && nearby && pending.get.awaiting_drop && !pending.get.resets_at.isNull
                && !resetTime.isNull && abs(parseTime(pending.get.resets_at.get).get - resetTime.get) <= 1.minutes;
            const completesDrop = moved && !dropped && nearby && pending.get.awaiting_schedule;

            if (completesSchedule) db.run("UPDATE usage_resets SET awaiting_drop=0 WHERE id=?", pending.get.id);
            else if (completesDrop)
                db.run("UPDATE usage_resets SET awaiting_schedule=0, resets_at=?, reason='drop+schedule' WHERE id=?", reset, pending.get.id);
            else if (dropped || moved)
            {
                const timing = prevReset.isNull ? "unknown" : atTime < prevReset.get - 1.minutes ? "early"
                    : parseTime(p.sampled_at).get <= prevReset.get + 1.minutes ? "expected" : "unknown";
                const id = UsageResetId(db.insert(`INSERT INTO usage_resets (account_id,account_name,provider,window_key,label,previous_used_pct,unused_pct,
                    previous_resets_at,resets_at,previous_sampled_at,detected_at,period_started_at,timing,reason,awaiting_drop,awaiting_schedule)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, a.id, a.name, a.provider, key, w.label, p.used_pct, 100 - p.used_pct, p.resets_at, reset,
                    p.sampled_at, at, periodStart, timing, dropped && moved ? "drop+schedule" : dropped ? "drop" : "schedule", moved && !dropped, dropped && !moved));
                periodStart = at;
                if (timing == "early") early ~= EarlyReset(id, key, w.label, p.used_pct, used, p.sampled_at, at, reset);
            }
        }
        db.run(`INSERT INTO usage_samples (account_id,account_name,provider,window_key,label,used_pct,resets_at,sampled_at,duration_ms,source,period_started_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`, a.id, a.name, a.provider, key, w.label, used, reset, at, duration, source, periodStart);
    }
    db.run(`DELETE FROM usage_samples WHERE sampled_at<? AND id NOT IN
        (SELECT MAX(id) FROM usage_samples GROUP BY account_id,account_name,provider,window_key)`, (atTime - SAMPLE_RETENTION).timestamp);
    return early;
}

/// What an account's turns cost over a period. Windows overlap, so this is the whole account's spend, never one model's share.
struct PeriodSpend
{
    import vibe.data.serialization : embedNullable;

    import headcount.agent.antigravity : PlanEstimate;
    import headcount.agent.codex : ApiEstimate;

    long turns;
    Nullable!double cost_usd;
    Nullable!long unknown_cost_turns, tokens_in, tokens_out, cache_read, cache_write;
    @embedNullable Nullable!ApiEstimate api_estimate; /// Codex reports no cost: what its tokens would cost at API rates
    @embedNullable Nullable!PlanEstimate plan_estimate; /// an Antigravity sign-in's share of its plan
}

/// A reset as it was recorded, with what the period before it cost.
struct ResetRecord
{
    UsageResetId id;
    Nullable!AccountId account_id;
    string account_name, provider, window_key, label;
    double previous_used_pct, unused_pct;
    Nullable!string previous_resets_at, resets_at;
    string previous_sampled_at, detected_at, period_started_at, timing, reason;
    long awaiting_drop, awaiting_schedule;
    PeriodSpend spend;
}

struct MonthWaste
{
    string month;
    long periods;
    double waste_pct;
}

/// One quota window: where it stands, how much of it went unused over its past periods, and those periods.
struct WindowHistory
{
    string key, label;
    double used_pct;
    Nullable!string resets_at;
    string sampled_at;
    long periods;
    Nullable!double waste_pct;
    MonthWaste[] months;
    PeriodSpend current_spend;
    ResetRecord[] resets;
}

/// An account's quota history. An archived one is what is kept of an account since deleted.
struct UsageHistory
{
    import vibe.data.serialization : embedNullable;

    import headcount.agent.antigravity : PlanEstimate;

    @embedNullable Nullable!string provider; /// given for an archived account, which has no other record
    string account;
    bool archived;
    long retention_days = SAMPLE_RETENTION.total!"days";
    @embedNullable Nullable!(PlanEstimate[string]) plan_estimate; /// Antigravity sign-ins: over the last day, week and month
    WindowHistory[] windows;
}

/// The quota history of a registered account.
UsageHistory usageHistory(DB db, const Account a, SysTime at)
{
    import headcount.agent.account : AccountKind;
    import headcount.agent.antigravity : PlanEstimate;

    UsageHistory h = {account: a.name};
    const agy = a.provider == "gemini" && a.kind != AccountKind.apiKey;
    if (agy)
    {
        PlanEstimate[string] recent;
        foreach (name, span; ["24h": 1.days, "7d": 7.days, "30d": 30.days]) recent[name] = planEstimate(db, a.id, (at - span).timestamp, null);
        h.plan_estimate = recent;
    }
    h.windows = windows(db, "account_id=?", [P(a.id)], (string start, string end) {
        import headcount.agent.codex : apiEstimate, TurnGroup;

        auto spend = db.one!PeriodSpend("SELECT COUNT(*) turns, SUM(cost_usd) cost_usd, SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) unknown_cost_turns,
            SUM(tokens_in) tokens_in, SUM(tokens_out) tokens_out, SUM(cache_read) cache_read, SUM(cache_write) cache_write
            FROM ledger WHERE account_id=? AND at>=? AND at<?", a.id, start, end).get;
        spend.api_estimate = apiEstimate(db.list!TurnGroup("SELECT model, COUNT(*) turns, 1.0 weight,
            SUM(tokens_in) tokens_in, SUM(tokens_out) tokens_out, SUM(cache_read) cache_read, SUM(cache_write) cache_write
            FROM ledger WHERE account_id=? AND at>=? AND at<? AND runtime='codex' AND cost_usd IS NULL
            GROUP BY model, tokens_in IS NULL, tokens_out IS NULL, cache_read IS NULL", a.id, start, end));
        if (agy) spend.plan_estimate = planEstimate(db, a.id, start, end);
        return spend;
    });
    return h;
}

/// What is kept of the accounts since deleted. Their turns can no longer be told apart, so no spend is given.
UsageHistory[] archivedUsage(DB db)
{
    UsageHistory[] kept;
    foreach (row; db.all("SELECT DISTINCT account_name name, provider FROM usage_samples WHERE account_id IS NULL"))
    {
        UsageHistory h = {provider: row["provider"].get!string, account: row["name"].get!string, archived: true};
        h.windows = windows(db, "account_id IS NULL AND account_name=? AND provider=?", [P(h.account), P(h.provider.get)], (string start, string end) => PeriodSpend.init);
        kept ~= h;
    }
    return kept;
}

// An Antigravity account's plan estimate over a period; `end` null leaves it open.
private auto planEstimate(DB db, AccountId account, string start, string end)
{
    import headcount.agent.antigravity : PlanTurns, summarize;

    auto params = [P(account), P(start)] ~ (end is null ? null : [P(end)]);
    return summarize(db.list!PlanTurns("SELECT COUNT(*) turns, SUM(e.usd) usd, COALESCE(e.status, 'unestimated') status,
        CASE WHEN e.status IS NULL THEN 'not measured' ELSE e.reason END reason
        FROM ledger l LEFT JOIN quota_estimates e ON e.ledger_id=l.id
        WHERE l.runtime='gemini' AND l.account_id=? AND l.at>=?" ~ (end is null ? "" : " AND l.at<?") ~ " GROUP BY 3, 4", params));
}

// Each window's latest sample, with its resets and what each period cost.
private WindowHistory[] windows(DB db, string filter, P[] whose, scope PeriodSpend delegate(string start, string end) spend)
{
    static struct Latest
    {
        string window_key, label;
        double used_pct;
        Nullable!string resets_at;
        string sampled_at, period_started_at;
    }

    static struct Waste
    {
        long periods;
        Nullable!double waste_pct;
    }

    WindowHistory[] found;
    foreach (w; db.list!Latest("SELECT * FROM usage_samples WHERE " ~ filter ~ " AND id IN (SELECT MAX(id) FROM usage_samples WHERE " ~ filter ~ " GROUP BY window_key)",
        whose ~ whose))
    {
        auto of = whose ~ [P(w.window_key)];
        const waste = db.one!Waste("SELECT COUNT(*) periods, AVG(unused_pct) waste_pct FROM usage_resets WHERE " ~ filter ~ " AND window_key=?", of).get;
        WindowHistory h = {key: w.window_key, label: w.label, used_pct: w.used_pct, resets_at: w.resets_at, sampled_at: w.sampled_at, periods: waste.periods,
            waste_pct: waste.waste_pct, current_spend: spend(w.period_started_at, w.sampled_at)};
        h.months = db.list!MonthWaste("SELECT substr(detected_at,1,7) month, COUNT(*) periods, AVG(unused_pct) waste_pct FROM usage_resets
            WHERE " ~ filter ~ " AND window_key=? GROUP BY month ORDER BY month", of);
        h.resets = db.list!ResetRecord("SELECT * FROM usage_resets WHERE " ~ filter ~ " AND window_key=? ORDER BY id DESC LIMIT 100", of);
        foreach (ref r; h.resets) r.spend = spend(r.period_started_at, r.detected_at);
        found ~= h;
    }
    return found;
}

private Duration abs(Duration d)
{
    return d < Duration.zero ? -d : d;
}

unittest
{
    import core.time : hours;
    import headcount.agent.account : UsageWindow;
    import headcount.db : testDb;

    auto db = testDb();
    scope (exit) db.close();
    Account a;
    a.id = AccountId(db.insertAccount("main", "claude", "default", "", "", now()));
    a.name = "main";
    a.provider = "claude";

    const start = parseTime("2026-12-01T00:00:00.000Z").get;
    UsageReading reading(Duration after, double used, Duration resetsAfter)
    {
        UsageReading r;
        r.ok = true;
        r.checked_at = (start + after).timestamp;
        r.windows = [UsageWindow(Nullable!string("weekly"), Nullable!long(7.days.total!"msecs"), "Weekly", Nullable!double(used),
            Nullable!string((start + resetsAfter).timestamp))];
        return r;
    }

    long count(string table)
    {
        return db.get("SELECT COUNT(*) n FROM " ~ table)["n"].get!long;
    }

    // Usage rising within one period is sampled and nothing else.
    assert(recordUsage(db, a, reading(0.hours, 10, 7.days)).length == 0 && recordUsage(db, a, reading(1.hours, 60, 7.days)).length == 0);
    assert(count("usage_samples") == 2 && count("usage_resets") == 0);
    // A replayed or failed reading is ignored.
    UsageReading failed;
    assert(recordUsage(db, a, reading(1.hours, 5, 7.days)).length == 0 && recordUsage(db, a, failed).length == 0 && count("usage_samples") == 2);

    // Usage falls and the schedule moves on a week, a day in: an early reset, with 40% unused.
    auto early = recordUsage(db, a, reading(24.hours, 2, 14.days));
    assert(early.length == 1 && early[0].previous_used_pct == 60 && early[0].used_pct == 2 && early[0].label == "Weekly");
    auto row = db.get("SELECT * FROM usage_resets");
    assert(row["timing"] == "early" && row["reason"] == "drop+schedule" && row["unused_pct"].get!double == 40 && row["awaiting_drop"] == 0);
    assert(db.get("SELECT period_started_at p FROM usage_samples ORDER BY id DESC LIMIT 1")["p"] == (start + 24.hours).timestamp);

    // The two halves of a reset seen in separate polls are one reset: first the drop, then the new schedule.
    assert(recordUsage(db, a, reading(14.days + 1.minutes, 0, 14.days)).length == 0);
    assert(db.get("SELECT reason, timing, awaiting_schedule w FROM usage_resets ORDER BY id DESC LIMIT 1")["w"] == 1);
    assert(recordUsage(db, a, reading(14.days + 5.minutes, 0, 21.days)).length == 0 && count("usage_resets") == 2);
    auto joined = db.get("SELECT reason, timing, awaiting_schedule w FROM usage_resets ORDER BY id DESC LIMIT 1");
    assert(joined["reason"] == "drop+schedule" && joined["timing"] == "expected" && joined["w"] == 0);

    // A changed sign-in starts a new baseline instead of reading as a reset.
    a.value = "elsewhere";
    assert(recordUsage(db, a, reading(15.days, 0, 40.days)).length == 0 && count("usage_resets") == 2);

    // Old samples are pruned, but each window keeps its latest.
    assert(recordUsage(db, a, reading(60.days, 1, 67.days)).length == 0 && count("usage_samples") == 1);

    // The history: the window as it stands, its two past periods, and what the account spent in each.
    db.run("INSERT INTO staff (handle, name, kind, status, created_at) VALUES ('ada','Ada','agent','active',?)", now());
    db.run("INSERT INTO sessions (staff_id, status, created_at, updated_at) VALUES (1,'idle',?,?)", now(), now());
    db.run("INSERT INTO ledger (session_id, staff_id, account_id, at, runtime, model, cost_usd, tokens_in, tokens_out) VALUES (1,1,?,?,'claude','opus-5',0.5,100,10)",
        a.id, (start + 2.hours).timestamp);
    auto told = usageHistory(db, a, start + 61.days);
    assert(told.account == "main" && !told.archived && told.retention_days == 30 && told.plan_estimate.isNull && told.provider.isNull && told.windows.length == 1);
    const w = told.windows[0];
    assert(w.key == "weekly" && w.label == "Weekly" && w.used_pct == 1 && w.periods == 3 && w.months.length == 2 && w.months[0] == MonthWaste("2026-12", 2, 69)
        && w.current_spend.turns == 0 && w.current_spend.cost_usd.isNull && !w.current_spend.api_estimate.isNull && w.current_spend.plan_estimate.isNull);
    assert(w.resets.length == 3 && w.resets[2].timing == "early" && w.resets[2].unused_pct == 40 && w.resets[2].spend.turns == 1 && w.resets[2].spend.cost_usd.get == 0.5
        && w.resets[2].spend.unknown_cost_turns.get == 0 && w.resets[0].spend.turns == 0 && w.resets[0].account_name == "main");

    // Once the account is deleted its history is kept by name, with no spend.
    assert(archivedUsage(db).length == 0);
    db.run("UPDATE usage_samples SET account_id=NULL");
    db.run("UPDATE usage_resets SET account_id=NULL");
    auto kept = archivedUsage(db);
    assert(kept.length == 1 && kept[0].archived && kept[0].provider.get == "claude" && kept[0].account == "main" && kept[0].windows[0].resets.length == 3
        && kept[0].windows[0].current_spend.api_estimate.isNull && kept[0].windows[0].resets[2].spend.turns == 0);
}

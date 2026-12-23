/**
 * Cost and token burn for the company, a project, a person, a session or a ticket, over a window of time.
 * Read from the ledger, which holds one row per finished turn. The turns of the scope are read once and every
 * figure is totalled from them here: asking SQLite for each total, bucket and breakdown apart reads the ledger
 * some twenty times.
 *
 * Cost is never one number. A Claude figure is the Claude SDK's own estimate, kept apart by the kind of account
 * it ran on: an API key spends money, a sign-in draws on a plan. Codex reports no cost and gets a partial estimate
 * at API rates. Antigravity reports tokens only and gets an estimated share of the plan set on its account.
 */
module headcount.company.burn;

import std.algorithm : all, canFind, filter, map, max, sort, sum, SwapStrategy;
import std.array : array;
import std.conv : to;
import std.datetime.systime : Clock, SysTime;
import std.datetime.timezone : UTC;
import std.string : strip;
import std.typecons : Nullable;

import vibe.data.json : Json;
import vibe.data.serialization : embedNullable;

import headcount.agent : backendOf;
import headcount.agent.antigravity : PlanEstimate, PlanTurns, summarize;
import headcount.agent.codex : ApiEstimate, apiEstimate, TurnGroup;
import headcount.company : Company;
import headcount.company.types;
import headcount.db : DB, P, parseTime, timestamp;

immutable BURN_WINDOWS = ["1h", "24h", "7d", "30d", "all"];
immutable BURN_SCOPES = ["company", "project", "staff", "session", "ticket"];

private enum HOUR = 3600, DAY = 86_400;
/// The chart never draws more buckets than this; all of history coarsens to fit, and its totals stay exact.
enum MAX_BUCKETS = 120;

// The length of a window and the width of its buckets, in seconds.
private long span(string window) => ["1h": HOUR, "24h": DAY, "7d": 7 * DAY, "30d": 30 * DAY][window];
private long width(string window) => ["1h": 300, "24h": HOUR, "7d": 6 * HOUR, "30d": DAY][window];

/// Turns that reported a cost, and what they reported.
struct Reported
{
    long turns, priced_turns;
    Nullable!double usd;
}

struct TokenCounts
{
    Nullable!long input, output, cache_read, cache_write;
    long counted_turns;
}

/// Cache writes by how long they are kept, for the turns that say. `unsplit` is what those turns wrote and did not place.
struct WriteSplit
{
    long turns, of_turns;
    Nullable!long w5m, w1h, unsplit;
}

struct ClaudeCost
{
    Reported api_key, signin, unknown;
    long turns;
}

/// A runtime other than Claude that did report a cost.
struct OtherCost
{
    string runtime;
    long turns, priced_turns;
    Nullable!double usd;
}

struct RuntimeUse
{
    string runtime;
    long turns, tokens;
}

struct BurnTotals
{
    long turns;
    TokenCounts tokens;
    WriteSplit cache_write_split;
    ClaudeCost claude;
    OtherCost[] other_reported;
    ApiEstimate codex_estimate;
    PlanEstimate agy_estimate;
    long unpriced_turns; /// turns with neither a reported cost nor any part of an estimate
    RuntimeUse[] runtimes;
}

/// One bucket of the chart.
struct BurnPoint
{
    string t;
    long turns;
    TokenCounts tokens;
    Nullable!double claude_api_key_usd, claude_signin_usd, claude_unknown_usd, other_reported_usd, codex_estimate_usd;
    long codex_turns, codex_covered_turns;
    Nullable!double agy_estimate_usd;
    long agy_turns, agy_covered_turns, unpriced_turns;
}

/// The burn of one project, person or ticket within the view.
struct BurnShare
{
    Json key;
    string label;
    Nullable!string ref_;
    long turns;
    Nullable!long tokens; /// null when no turn reported a count: unknown, not zero
    Nullable!double claude_sdk_usd, codex_estimate_usd;
    long codex_turns, codex_covered_turns;
    Nullable!double agy_estimate_usd;
    long agy_turns, agy_covered_turns;
}

struct Breakdown
{
    string by;
    BurnShare[] rows;
}

struct BurnScope
{
    string kind;
    Nullable!string ref_;
    string label;
}

struct NoLedger
{
    string account, provider, reason;
}

struct BurnNotes
{
    string claude, codex, gemini;
    @embedNullable Nullable!string attribution;
    string time;
}

struct BurnView
{
    BurnScope scope_;
    string window, generated_at;
    Nullable!string start, first_turn_at;
    long bucket_s;
    BurnTotals totals;
    BurnTotals[string] quick; /// the totals of the usual windows, for switching between them
    BurnPoint[] series;
    Breakdown[] breakdowns;
    bool split_available = true;
    NoLedger[] unavailable; /// accounts that run no sessions: their burn is unknown, not zero
    BurnNotes notes;
}

// One finished turn, with what is known of its account, its plan estimate and its ticket's project.
private struct Turn
{
    string at;
    StaffId staff_id;
    Nullable!long ticket_id;
    Nullable!string runtime, model, kind;
    Nullable!double cost_usd;
    Nullable!long tokens_in, tokens_out, cache_read, cache_write, cache_write_5m, cache_write_1h;
    Nullable!double plan_usd;
    Nullable!string plan_status, plan_reason;
    Nullable!long project_id;
}

// Seconds since 1970 of a stored timestamp, "YYYY-MM-DDTHH:MM:SS…Z". The text is trusted: the ledger writes it.
private long unixOf(string at) pure nothrow @nogc @safe
{
    long n(size_t from, size_t digits)
    {
        long v;
        foreach (c; at[from .. from + digits]) v = v * 10 + (c - '0');
        return v;
    }

    if (at.length < 19) return 0;
    // Days from the civil date, by the usual era arithmetic.
    long y = n(0, 4);
    const m = n(5, 2), d = n(8, 2);
    y -= m <= 2;
    const era = y / 400, yoe = y - era * 400;
    const doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
    const days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    return days * DAY + n(11, 2) * HOUR + n(14, 2) * 60 + n(17, 2);
}

// The key of turns that have none: no ticket, or no grouping at all.
private enum long NONE = long.min;

// Turns grouped by a key, a runtime and the basis of the account they ran on.
private struct Row
{
    long k;
    Nullable!string runtime;
    string basis;
    long turns, priced;
    Nullable!double usd;
    long counted;
    Nullable!long tin, tout, cread, cwrite;
    long split_turns;
    Nullable!long w5m, w1h, split_write;
}

private struct CodexRow
{
    long k;
    Nullable!string model;
    long turns;
    double weight;
    Nullable!long tokens_in, tokens_out, cache_read, cache_write;
}

private struct PlanRow
{
    long k;
    long turns;
    Nullable!double usd;
    string status;
    Nullable!string reason;
}

// The turns from a time on, grouped by a key of the caller's choosing.
private Read gather(const Turn[] turns, string from, scope long delegate(ref const Turn) key)
{
    static struct RowKey
    {
        long k;
        string runtime, basis;
    }

    static struct CodexKey
    {
        long k;
        string model;
        bool noModel, noInput, noOutput, noRead;
    }

    static struct PlanKey
    {
        long k;
        string status, reason;
        bool noReason;
    }

    static void add(T)(ref Nullable!T so, const Nullable!T more)
    {
        if (!more.isNull) so = so.get(0) + more.get;
    }

    Read r;
    size_t[RowKey] rows;
    size_t[CodexKey] codex;
    size_t[PlanKey] plans;
    foreach (ref t; turns)
    {
        if (from !is null && t.at < from) continue;
        const k = key(t);
        const runtime = t.runtime.get("");
        // A turn with no account, or with one since deleted, has no known basis: it could have run on either kind.
        const kind = t.kind.get("");
        const basis = runtime != "claude" ? "other" : kind == "api_key_env" ? "api_key" : kind == "config_dir" || kind == "default" ? "signin" : "unknown";
        auto at = rows.require(RowKey(k, runtime, basis), {
            r.rows ~= Row(k, t.runtime, basis);
            return r.rows.length - 1;
        }());
        auto row = &r.rows[at];
        const split = !t.cache_write_5m.isNull || !t.cache_write_1h.isNull;
        row.turns++;
        row.priced += !t.cost_usd.isNull;
        row.counted += !t.tokens_out.isNull;
        row.split_turns += split;
        add(row.usd, t.cost_usd);
        add(row.tin, t.tokens_in);
        add(row.tout, t.tokens_out);
        add(row.cread, t.cache_read);
        add(row.cwrite, t.cache_write);
        add(row.w5m, t.cache_write_5m);
        add(row.w1h, t.cache_write_1h);
        if (split) add(row.split_write, t.cache_write);

        // Codex turns are grouped before repricing, so that each model keeps its own rates.
        if (runtime == "codex" && t.cost_usd.isNull)
        {
            at = codex.require(CodexKey(k, t.model.get(null), t.model.isNull, t.tokens_in.isNull, t.tokens_out.isNull, t.cache_read.isNull), {
                r.codex ~= CodexRow(k, t.model, 0, 1.0);
                return r.codex.length - 1;
            }());
            auto g = &r.codex[at];
            g.turns++;
            add(g.tokens_in, t.tokens_in);
            add(g.tokens_out, t.tokens_out);
            add(g.cache_read, t.cache_read);
            add(g.cache_write, t.cache_write);
        }
        if (runtime == "gemini")
        {
            const measured = !t.plan_status.isNull;
            const status = measured ? t.plan_status.get : "unestimated";
            const reason = measured ? t.plan_reason : Nullable!string("not measured");
            at = plans.require(PlanKey(k, status, reason.get(null), reason.isNull), {
                r.plans ~= PlanRow(k, 0, Nullable!double.init, status, reason);
                return r.plans.length - 1;
            }());
            r.plans[at].turns++;
            add(r.plans[at].usd, t.plan_usd);
        }
    }
    return r;
}

// One grouping of one window: what every figure is made from.
private struct Read
{
    Row[] rows;
    CodexRow[] codex;
    PlanRow[] plans;

    // The totals of every group, or of the one with this key.
    BurnTotals totals(long only) const => totals(true, only);

    BurnTotals totals(bool one = false, long only = NONE) const
    {
        bool wanted(long k) => !one || k == only;
        BurnTotals t;
        Nullable!long add(Nullable!long so, Nullable!long more) => more.isNull ? so : Nullable!long(so.get(0) + more.get);
        Nullable!double addUsd(Nullable!double so, Nullable!double more) => more.isNull ? so : Nullable!double(so.get(0) + more.get);
        Nullable!long w5m, w1h, splitWrite;
        Reported*[string] claude = ["api_key": &t.claude.api_key, "signin": &t.claude.signin, "unknown": &t.claude.unknown];
        long priced;
        foreach (r; rows)
        {
            if (!wanted(r.k)) continue;
            const runtime = r.runtime.get("");
            t.turns += r.turns;
            priced += r.priced;
            t.tokens.input = add(t.tokens.input, r.tin);
            t.tokens.output = add(t.tokens.output, r.tout);
            t.tokens.cache_read = add(t.tokens.cache_read, r.cread);
            t.tokens.cache_write = add(t.tokens.cache_write, r.cwrite);
            t.tokens.counted_turns += r.counted;
            t.cache_write_split.turns += r.split_turns;
            w5m = add(w5m, r.w5m);
            w1h = add(w1h, r.w1h);
            splitWrite = add(splitWrite, r.split_write);
            if (runtime == "claude") t.claude.turns += r.turns;
            if (auto to = r.basis in claude)
            {
                (*to).turns += r.turns;
                (*to).priced_turns += r.priced;
                (*to).usd = addUsd((*to).usd, r.usd);
            }
            else if (r.priced && !t.other_reported.canFind!(o => o.runtime == runtime)) t.other_reported ~= OtherCost(runtime);
            auto use = t.runtimes.filter!(u => u.runtime == runtime);
            const tokens = r.tin.get(0) + r.tout.get(0) + r.cread.get(0) + r.cwrite.get(0);
            if (use.empty) t.runtimes ~= RuntimeUse(runtime, r.turns, tokens);
            else
            {
                use.front.turns += r.turns;
                use.front.tokens += tokens;
            }
        }
        // A runtime other than Claude that reported a cost on any turn is shown with all of its turns.
        foreach (ref o; t.other_reported)
            foreach (r; rows)
                if (wanted(r.k) && r.basis == "other" && r.runtime.get("") == o.runtime)
                {
                    o.turns += r.turns;
                    o.priced_turns += r.priced;
                    o.usd = addUsd(o.usd, r.usd);
                }
        t.runtimes.sort!((a, b) => a.runtime < b.runtime);
        t.cache_write_split.of_turns = t.turns;
        t.cache_write_split.w5m = w5m;
        t.cache_write_split.w1h = w1h;
        if (t.cache_write_split.turns) t.cache_write_split.unsplit = max(0, splitWrite.get(0) - w5m.get(0) - w1h.get(0));
        t.codex_estimate = apiEstimate(codex.filter!(g => wanted(g.k)).map!(g => TurnGroup(g.model, g.turns, g.weight, g.tokens_in, g.tokens_out, g.cache_read, g.cache_write)).array);
        t.agy_estimate = summarize(plans.filter!(p => wanted(p.k)).map!(p => PlanTurns(p.turns, p.usd, p.status, p.reason)).array);
        t.unpriced_turns = t.turns - priced - t.codex_estimate.covered_turns - t.agy_estimate.estimated_turns;
        return t;
    }

    // The keys met, in the order the ledger gave them.
    long[] keys() const
    {
        long[] met;
        foreach (r; rows)
            if (!met.canFind(r.k)) met ~= r.k;
        return met;
    }
}

final class Burn
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// The burn of one scope over one window, as it stood at `at`.
    BurnView of(string scope_, string id = null, string window = "7d", SysTime at = Clock.currTime(UTC()))
    {
        import std.array : join;
        import std.regex : ctRegex, replaceFirst;

        if (!BURN_SCOPES.canFind(scope_)) fail("Unknown burn scope: " ~ scope_);
        if (!BURN_WINDOWS.canFind(window)) fail("Unknown burn window: " ~ window ~ "; use " ~ BURN_WINDOWS.join(", "));
        string need()
        {
            if (!id.length) fail("A " ~ scope_ ~ " burn view needs an id");
            return id;
        }

        // Which turns the view covers.
        string where;
        P[] whose;
        BurnView view = {window: window};
        view.scope_.kind = scope_;
        final switch (scope_)
        {
        case "company":
            where = "1";
            view.scope_.label = "Company";
            break;
        case "project":
            // A turn belongs to the project its ticket is in now: moving a ticket moves its history.
            const p = company.projects.get(need());
            where = "l.ticket_id IN (SELECT id FROM tickets WHERE project_id=?)";
            whose = [P(p.id)];
            view.scope_.label = p.name;
            view.scope_.ref_ = "P:" ~ p.slug;
            break;
        case "staff":
            const s = company.org.staff(need());
            where = "l.staff_id=?";
            whose = [P(s.id)];
            view.scope_.label = "@" ~ s.handle;
            view.scope_.ref_ = "@" ~ s.handle;
            break;
        case "session":
            const s = company.sessions.get(SessionId(numberIn(need(), 'S')));
            where = "l.session_id=?";
            whose = [P(s.id)];
            view.scope_.label = "S-" ~ s.id.to!string;
            view.scope_.ref_ = view.scope_.label;
            break;
        case "ticket":
            const t = company.tickets.get(TicketId(numberIn(need(), 'T')));
            where = "l.ticket_id=?";
            whose = [P(t.id)];
            view.scope_.label = "T-" ~ t.id.to!string ~ " " ~ t.title;
            view.scope_.ref_ = "T-" ~ t.id.to!string;
            break;
        }

        const end = at.toUnixTime!long;
        static string isoAt(long seconds) => SysTime.fromUnixTime(seconds, UTC()).timestamp;

        // Every turn of the scope, whatever the window: the totals of the other usual windows are shown beside it.
        const turns = db.list!Turn("SELECT l.at, l.staff_id, l.ticket_id, l.runtime, l.model, a.kind, l.cost_usd, l.tokens_in, l.tokens_out, l.cache_read, l.cache_write,
            l.cache_write_5m, l.cache_write_1h, e.usd plan_usd, e.status plan_status, e.reason plan_reason, t.project_id
            FROM ledger l LEFT JOIN accounts a ON a.id=l.account_id LEFT JOIN quota_estimates e ON e.ledger_id=l.id LEFT JOIN tickets t ON t.id=l.ticket_id
            WHERE " ~ where ~ " ORDER BY l.id", whose);
        Read read(scope long delegate(ref const Turn) key, Nullable!long from) => gather(turns, from.isNull ? null : isoAt(from.get), key);
        long together(ref const Turn) => NONE;

        foreach (ref t; turns)
            if (view.first_turn_at.isNull || t.at < view.first_turn_at.get) view.first_turn_at = t.at;
        long start, bucket;
        if (window == "all")
        {
            start = view.first_turn_at.isNull ? end - DAY : parseTime(view.first_turn_at.get).get.toUnixTime!long;
            bucket = 364 * DAY;
            foreach (b; [DAY, 7 * DAY, 28 * DAY, 91 * DAY, 364 * DAY])
                if (cast(double)(end - start) / b <= MAX_BUCKETS)
                {
                    bucket = b;
                    break;
                }
        }
        else
        {
            start = end - span(window);
            bucket = width(window);
        }
        const since = window == "all" ? Nullable!long.init : Nullable!long(start);
        view.generated_at = isoAt(end);
        if (window != "all" || !view.first_turn_at.isNull) view.start = isoAt(start);
        view.bucket_s = bucket;
        view.totals = read(&together, since).totals;

        // Buckets are aligned to the Unix epoch, so to UTC days; a turn lands in the bucket in which it finished.
        const byBucket = read((ref const Turn t) => unixOf(t.at) / bucket * bucket, since);
        for (long t = start / bucket * bucket; t <= end; t += bucket)
        {
            const tt = byBucket.totals(t);
            Nullable!double other;
            foreach (o; tt.other_reported)
                if (!o.usd.isNull) other = other.get(0) + o.usd.get;
            view.series ~= BurnPoint(isoAt(t), tt.turns, tt.tokens, tt.claude.api_key.usd, tt.claude.signin.usd, tt.claude.unknown.usd, other, tt.codex_estimate.usd,
                tt.codex_estimate.turns, tt.codex_estimate.covered_turns, tt.agy_estimate.usd, tt.agy_estimate.turns, tt.agy_estimate.estimated_turns, tt.unpriced_turns);
        }

        // Who or what the burn went to, one level down.
        Breakdown shares(string by, scope long delegate(ref const Turn) key, Json delegate(long) keyOf, string delegate(long) label, Nullable!string delegate(long) reference)
        {
            const r = read(key, since);
            Breakdown b = {by: by};
            long[] keys;
            foreach (k; r.keys)
            {
                const tt = r.totals(k);
                const parts = [tt.tokens.input, tt.tokens.output, tt.tokens.cache_read, tt.tokens.cache_write];
                const claude = [tt.claude.api_key.usd, tt.claude.signin.usd, tt.claude.unknown.usd];
                keys ~= k;
                BurnShare share = {
                    key: Json(cast(long) keys.length - 1), turns: tt.turns,
                    tokens: parts.all!(v => v.isNull) ? Nullable!long.init : Nullable!long(parts.map!(v => v.get(0)).sum),
                    claude_sdk_usd: claude.all!(v => v.isNull) ? Nullable!double.init : Nullable!double(claude.map!(v => v.get(0)).sum),
                    codex_estimate_usd: tt.codex_estimate.usd, codex_turns: tt.codex_estimate.turns, codex_covered_turns: tt.codex_estimate.covered_turns,
                    agy_estimate_usd: tt.agy_estimate.usd, agy_turns: tt.agy_estimate.turns, agy_covered_turns: tt.agy_estimate.estimated_turns,
                };
                b.rows ~= share;
            }
            b.rows.sort!((x, y) => x.tokens.get(-1) != y.tokens.get(-1) ? x.tokens.get(-1) > y.tokens.get(-1) : x.turns > y.turns, SwapStrategy.stable);
            if (b.rows.length > 25) b.rows.length = 25;
            // Named only once it is known which are shown.
            foreach (ref share; b.rows)
            {
                const k = keys[share.key.get!long];
                share.key = keyOf(k);
                share.label = label(k);
                share.ref_ = reference(k);
            }
            return b;
        }

        Json number(long k) => k == NONE ? Json(null) : Json(k);
        string handle(long k)
        {
            auto row = db.get("SELECT handle FROM staff WHERE id=?", k);
            return row.type == Json.Type.object ? "@" ~ row["handle"].get!string : "staff " ~ k.to!string;
        }

        Breakdown byStaff() => shares("staff", (ref const Turn t) => t.staff_id.value, &number, &handle, k => Nullable!string(handle(k)));
        Breakdown byTicket() => shares("ticket", (ref const Turn t) => t.ticket_id.get(NONE), &number, (k) {
            if (k == NONE) return "No ticket";
            auto row = db.get("SELECT title FROM tickets WHERE id=?", k);
            return ("T-" ~ k.to!string ~ " " ~ (row.type == Json.Type.object ? row["title"].get!string : "")).strip;
        }, k => k == NONE ? Nullable!string.init : Nullable!string("T-" ~ k.to!string));
        // By the project each turn's ticket is in now. "No ticket" is kept apart from "a ticket in no project", which is keyed zero.
        Project[long] projects;
        foreach (p; db.list!Project("SELECT * FROM projects")) projects[p.id.value] = p;
        Breakdown byProject() => shares("project", (ref const Turn t) => t.ticket_id.isNull ? NONE : t.project_id.get(0) in projects ? t.project_id.get : 0,
            k => Json(k == NONE ? "-no-ticket" : k == 0 ? "-no-project" : projects[k].slug),
            k => k == NONE ? "No ticket" : k == 0 ? "Ticket without a project" : projects[k].name,
            k => k == NONE || k == 0 ? Nullable!string.init : Nullable!string("P:" ~ projects[k].slug));

        if (scope_ == "company") view.breakdowns = [byProject(), byStaff()];
        else if (scope_ == "project") view.breakdowns = [byStaff(), byTicket()];
        else if (scope_ == "staff") view.breakdowns = [byTicket()];
        else if (scope_ == "ticket") view.breakdowns = [byStaff()];

        foreach (w; ["1h", "24h", "7d", "all"])
            view.quick[w] = w == window ? view.totals : read(&together, w == "all" ? Nullable!long.init : Nullable!long(end - span(w))).totals;

        foreach (a; company.accounts.all)
            if (!backendOf(a).runnable(a.kind))
                view.unavailable ~= NoLedger(a.name, a.provider, "This provider records no turns in the ledger, so its cost, credits and tokens are unknown (not zero).");
        view.notes.claude = "Claude cost is the Claude SDK estimate (total_cost_usd), not an invoice. The basis comes from the account's current kind: API-key accounts spend money; sign-in accounts draw on a subscription. Turns with no account or a deleted one have an unknown basis.";
        view.notes.codex = "Codex reports no cost. Its figure is the partial API-equivalent estimate (T-8): hypothetical, not a bill.";
        view.notes.gemini = "Antigravity reports tokens but no cost or credits. Its figure is an estimated subscription allocation of the plan set on the account, not a bill; turns without trustworthy quota evidence or a plan stay unpriced, never zero.";
        if (scope_ == "project" || scope_ == "company")
            view.notes.attribution = "Project totals use each turn's ticket and that ticket's current project; moving a ticket moves its history. Turns with no ticket belong to no project.";
        view.notes.time = "Turns are counted when they finish. Buckets are aligned to UTC.";
        return view;
    }
}

// The number in "S-12", "s12" or "12".
private long numberIn(string reference, char letter)
{
    import std.ascii : toLower;

    auto text = reference;
    if (text.length && text[0].toLower == letter.toLower) text = text[1 .. $];
    if (text.length && text[0] == '-') text = text[1 .. $];
    try return text.to!long;
    catch (Exception) return 0;
}

unittest
{
    import core.time : hours, minutes;
    import std.exception : collectExceptionMsg;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;

    foreach (text; ["1970-01-01T00:00:00.000Z", "2000-02-29T23:59:59.999Z", "2026-12-21T12:00:00.000Z", "2027-01-01T00:00:01.000Z", "2100-03-01T06:07:08.000Z"])
        assert(unixOf(text) == parseTime(text).get.toUnixTime!long, text);

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Port the store"));
    const at = parseTime("2026-12-21T12:00:00.000Z").get;
    company.db.run("INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,'idle',?,?)", ada, at.timestamp, at.timestamp);
    void turn(SysTime when, string runtime, Nullable!double usd, long tin, long tout, Nullable!TicketId on = Nullable!TicketId.init)
    {
        company.db.run("INSERT INTO ledger (session_id, staff_id, ticket_id, at, runtime, model, cost_usd, tokens_in, tokens_out, cache_read, cache_write)
            VALUES (1,?,?,?,?,?,?,?,?,0,0)", ada, on, when.timestamp, runtime, runtime == "codex" ? "gpt-6" : "opus-5", usd, tin, tout);
    }

    alias N = Nullable!double;
    turn(at - 30.minutes, "claude", N(0.5), 100, 10, Nullable!TicketId(ticket));
    turn(at - 2.hours, "claude", N(0.25), 50, 5);
    turn(at - 3.hours, "codex", N.init, 40, 4);
    turn(at - 100.hours, "claude", N(1), 1, 1);

    auto day = company.burn.of("company", null, "24h", at);
    assert(day.totals.turns == 3 && day.totals.tokens.input.get == 190 && day.totals.claude.unknown.usd.get == 0.75 && day.totals.claude.turns == 2
        && day.totals.claude.api_key.usd.isNull && day.totals.codex_estimate.turns == 1 && day.totals.runtimes.map!(r => r.runtime).array == ["claude", "codex"]);
    assert(day.bucket_s == 3600 && day.series.length == 25 && day.series[$ - 1].turns == 0 && day.series[$ - 2].turns == 1 && day.series[$ - 2].claude_unknown_usd.get == 0.5
        && day.series.map!(p => p.turns).sum == 3 && day.start.get == "2026-12-20T12:00:00.000Z" && day.first_turn_at.get == (at - 100.hours).timestamp);
    assert(day.quick["1h"].turns == 1 && day.quick["7d"].turns == 4 && day.quick["all"].turns == 4 && day.quick["24h"].turns == 3);
    assert(day.breakdowns.length == 2 && day.breakdowns[0].by == "project" && day.breakdowns[0].rows.map!(r => r.label).array == ["Ticket without a project", "No ticket"]
        && day.breakdowns[1].rows[0].label == "@ada" && day.breakdowns[1].rows[0].key == Json(ada.value) && day.breakdowns[1].rows[0].tokens.get == 209);
    assert(!day.notes.attribution.isNull && day.scope_.label == "Company" && day.scope_.ref_.isNull);

    auto one = company.burn.of("ticket", "T-1", "all", at);
    assert(one.totals.turns == 1 && one.scope_.label == "T-1 Port the store" && one.bucket_s == DAY && one.breakdowns.length == 1 && one.notes.attribution.isNull
        && one.breakdowns[0].rows[0].ref_.get == "@ada");
    auto person = company.burn.of("staff", "ada", "all", at);
    assert(person.totals.turns == 4 && person.breakdowns[0].by == "ticket" && person.breakdowns[0].rows[1].label == "No ticket" && person.breakdowns[0].rows[1].key.type == Json.Type.null_
        && person.breakdowns[0].rows[0].label == "T-1 Port the store" && person.breakdowns[0].rows[0].key == Json(1));
    assert(collectExceptionMsg(company.burn.of("planet")) == "Unknown burn scope: planet");
    assert(collectExceptionMsg(company.burn.of("company", null, "2d")) == "Unknown burn window: 2d; use 1h, 24h, 7d, 30d, all");
    assert(collectExceptionMsg(company.burn.of("ticket")) == "A ticket burn view needs an id");
}

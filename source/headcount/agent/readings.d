/**
 * Asking a vendor's client about an account: who it is, how much of its limits is used, and which models
 * it offers.
 *
 * Each client is started for the question alone and given no prompt, so a reading spends nothing. What it
 * answers is turned into a `UsageReading` by a function that knows nothing of processes; the functions that
 * run the client wait on it, and are meant for a thread of their own.
 */
module headcount.agent.readings;

import core.time : Duration, MonoTime, seconds;
import std.algorithm : any, canFind, map;
import std.array : array;
import std.conv : to;
import std.string : strip;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.agent.account : Model, UsageReading, UsageWindow, WEEK_MS;
import headcount.agent.client : Child, Heard, Inbox;
import headcount.agent.planuse : WeeklyRead, weeklyRead;
import headcount.db : now, timestamp;

/// How long a client is given to answer everything a reading asks.
private enum PATIENCE = 45.seconds;

private Json at(const Json j, string key) => j.type == Json.Type.object ? cast() j[key] : Json.undefined;
private string text(const Json j) => j.type == Json.Type.string ? j.get!string : null;
private Nullable!string known(string s) => s.length ? Nullable!string(s) : Nullable!string.init;
private Nullable!double number(const Json j) => j.type == Json.Type.int_ ? Nullable!double(cast(double) j.get!long)
    : j.type == Json.Type.float_ ? Nullable!double(j.get!double) : Nullable!double.init;

/// A reading that could not be taken.
UsageReading noReading(string why)
{
    UsageReading r;
    r.checked_at = now();
    r.error = why.length > 300 ? why[0 .. 300] : why;
    return r;
}

/// A reading from what Claude Code says when a session is opened and when it is asked for its usage.
UsageReading claudeReading(const Json opened, const Json usage)
{
    import std.regex : ctRegex, replaceFirst;

    const account = at(opened, "account");
    // The client opens a session without a sign-in too, and lists its models; it is the first message that fails.
    if (text(at(account, "tokenSource")) == "none" && !text(at(account, "apiKeySource")).length) return noReading("Not signed in");
    UsageReading r;
    r.ok = true;
    r.checked_at = now();
    r.identity = known(text(at(account, "email")).length ? text(at(account, "email")) : text(at(account, "organization")));
    r.plan = known(text(at(usage, "subscription_type")).length ? text(at(usage, "subscription_type"))
            : text(at(account, "subscriptionType")).length ? text(at(account, "subscriptionType")) : text(at(account, "apiKeySource")).length ? "API key" : null);
    const limits = at(usage, "rate_limits");
    void add(string label, const Json w, string key, long duration = 0)
    {
        const base = number(at(w, "utilization"));
        if (base.isNull) return;
        const precise = number(at(w, "utilization_precise"));
        // The display percentage can still be below 100 when Claude has blocked the account.
        auto window = UsageWindow(Nullable!string("claude:" ~ key), duration ? Nullable!long(duration) : Nullable!long.init, label,
            precise.isNull ? base : precise, known(text(at(w, "resets_at"))), base);
        if (key == "seven_day_oauth_apps") r.seven_day_oauth_apps = window;
        else r.windows ~= window;
    }

    if (limits.type == Json.Type.object)
    {
        add("5-hour", at(limits, "five_hour"), "five_hour", 5 * 3_600_000L);
        add("Weekly", at(limits, "seven_day"), "seven_day", WEEK_MS);
        add("Weekly, Opus", at(limits, "seven_day_opus"), "seven_day_opus", WEEK_MS);
        add("Weekly, Sonnet", at(limits, "seven_day_sonnet"), "seven_day_sonnet", WEEK_MS);
        add("Weekly, OAuth apps", at(limits, "seven_day_oauth_apps"), "seven_day_oauth_apps", WEEK_MS);
        auto scoped = at(limits, "model_scoped");
        if (scoped.type == Json.Type.array)
            foreach (m; scoped) add(text(at(m, "display_name")), m, "model:" ~ (text(at(m, "model")).length ? text(at(m, "model")) : text(at(m, "display_name"))));
        const extra = at(limits, "extra_usage");
        if (at(extra, "is_enabled").type == Json.Type.bool_ && at(extra, "is_enabled").get!bool) add("Extra usage", extra, "extra_usage");
    }
    // A missing or malformed row must not disappear into an apparently complete reading.
    // Older readings also dropped malformed five-hour rows. Only the parser can attest absence.
    const five = at(limits, "five_hour");
    r.five_hour_absent = five.type == Json.Type.undefined || five.type == Json.Type.null_;
    const scopedRows = at(limits, "model_scoped");
    r.retry_capacity = at(usage, "rate_limits_available") == Json(true)
        && at(at(limits, "extra_usage"), "is_enabled") == Json(false) && !text(at(account, "apiKeySource")).length
        && scopedRows.type == Json.Type.array && scopedRows.length > 0;
    if (r.retry_capacity)
    {
        foreach (m; scopedRows)
            if (number(at(m, "utilization")).isNull) r.retry_capacity = false;
        foreach (key; ["five_hour", "seven_day_opus", "seven_day_sonnet", "seven_day_oauth_apps"])
        {
            const w = at(limits, key);
            if (w.type != Json.Type.undefined && w.type != Json.Type.null_ && number(at(w, "utilization")).isNull) r.retry_capacity = false;
        }
    }
    auto models = at(opened, "models");
    if (models.type == Json.Type.array)
        foreach (m; models)
        {
            const resolved = text(at(m, "resolvedModel"));
            if (text(at(m, "value")) == "default")
            {
                // The default names the model it stands for, or says it at the start of its description.
                const named = resolved.length ? resolved : text(at(m, "description")).replaceFirst(ctRegex!`\s*[·•|].*$`, "").strip;
                r.default_model = known(named);
                continue;
            }
            const id = resolved.length ? resolved : text(at(m, "value"));
            if (!id.length || r.models.any!(have => have.id == id)) continue;
            Model model = {id: id, name: known(text(at(m, "displayName")))};
            auto levels = at(m, "supportedEffortLevels");
            if (!(at(m, "supportsEffort").type == Json.Type.bool_ && !at(m, "supportsEffort").get!bool) && levels.type == Json.Type.array)
                foreach (level; levels) model.effort_levels ~= text(level);
            r.models ~= model;
        }
    if (!(at(usage, "rate_limits_available").type == Json.Type.bool_ && at(usage, "rate_limits_available").get!bool))
        r.note = "Plan limits do not apply to this account (API key or third-party provider)";
    return r;
}

private string spanLabel(long minutes) => !minutes ? "Limit" : minutes == 300 ? "5-hour" : minutes == 10_080 ? "Weekly"
    : minutes % 1440 == 0 ? (minutes / 1440).to!string ~ "-day" : ((minutes + 30) / 60).to!string ~ "-hour";

/// A reading from what the Codex client says of its account, its limits and its models. Null `account` is no sign-in.
UsageReading codexReading(const Json account, const Json limits, const Json[] models)
{
    import std.array : join, replace;
    import std.datetime.systime : SysTime;
    import std.datetime.timezone : UTC;

    if (account.type != Json.Type.object)
    {
        auto none = noReading("Not signed in");
        return none;
    }
    UsageReading r;
    r.ok = true;
    r.checked_at = now();
    r.identity = known(text(at(account, "email")).length ? text(at(account, "email")) : text(at(account, "type")));
    r.plan = known(text(at(account, "planType")).length ? text(at(account, "planType")) : text(at(account, "type")));
    string[] notes;
    // Limits come keyed by what they limit; an older client reports the one.
    Json byId = at(limits, "rateLimitsByLimitId");
    if (byId.type != Json.Type.object) byId = at(limits, "rateLimits").type == Json.Type.object ? Json(["codex": at(limits, "rateLimits")]) : Json.emptyObject;
    // In the order of their names, so that a reading reads the same each time.
    import std.algorithm : sort;

    string[] ids;
    foreach (string id, _; byId) ids ~= id;
    foreach (id; ids.sort)
    {
        const limit = byId[id];
        const prefix = text(at(limit, "limitName")).length ? text(at(limit, "limitName")) ~ ", " : "";
        foreach (slot; ["primary", "secondary"])
        {
            const w = at(limit, slot);
            if (w.type != Json.Type.object) continue;
            const minutes = at(w, "windowDurationMins").type == Json.Type.int_ ? at(w, "windowDurationMins").get!long : 0;
            const resets = number(at(w, "resetsAt"));
            r.windows ~= UsageWindow(Nullable!string("codex:" ~ id ~ ":" ~ slot ~ ":" ~ (minutes ? minutes.to!string : "unknown")), minutes ? Nullable!long(minutes * 60_000) : Nullable!long.init,
                prefix ~ spanLabel(minutes), number(at(w, "usedPercent")),
                resets.isNull || resets.get == 0 ? Nullable!string.init : Nullable!string(timestamp(SysTime.fromUnixTime(cast(long) resets.get, UTC()))));
        }
        if (text(at(limit, "rateLimitReachedType")).length) notes ~= text(at(limit, "rateLimitReachedType")).replace("_", " ");
        const credits = at(limit, "credits");
        if (at(credits, "hasCredits").type == Json.Type.bool_ && at(credits, "hasCredits").get!bool)
            notes ~= at(credits, "unlimited").type == Json.Type.bool_ && at(credits, "unlimited").get!bool ? "unlimited credits"
                : "credits " ~ (at(credits, "balance").type == Json.Type.string ? text(at(credits, "balance")) : at(credits, "balance").toString);
    }
    foreach (m; models)
    {
        const id = text(at(m, "id")).length ? text(at(m, "id")) : text(at(m, "model"));
        if (!id.length || (at(m, "hidden").type == Json.Type.bool_ && at(m, "hidden").get!bool)) continue;
        Model model = {id: id, name: known(text(at(m, "displayName"))), isDefault: at(m, "isDefault").type == Json.Type.bool_ && at(m, "isDefault").get!bool,
            default_effort: known(text(at(m, "defaultReasoningEffort")))};
        auto efforts = at(m, "supportedReasoningEfforts");
        if (efforts.type == Json.Type.array)
            foreach (e; efforts) model.effort_levels ~= text(at(e, "reasoningEffort"));
        if (model.isDefault && r.default_model.isNull) r.default_model = id;
        r.models ~= model;
    }
    r.note = known(notes.join("; "));
    return r;
}

// A client being asked things: lines written to it, and the answer to each waited for.
private struct Asking
{
    Child child;
    Inbox inbox;
    MonoTime until;

    // The next line that `mine` accepts, as JSON. Throws when the client goes or the time is up.
    Json answer(scope bool delegate(Json) mine)
    {
        for (;;)
        {
            const left = until - MonoTime.currTime;
            if (left <= Duration.zero) throw new Exception("timed out");
            auto heard = inbox.take(left);
            if (heard.kind == Heard.Kind.gone)
            {
                const said = child.complaint;
                throw new Exception("the client exited" ~ (said.length ? ": " ~ said[$ > 200 ? $ - 200 : 0 .. $] : ""));
            }
            if (heard.kind != Heard.Kind.line) continue;
            Json m;
            try m = parseJsonString(heard.text);
            catch (Exception) continue;
            if (mine(m)) return m;
        }
    }
}

/**
 * A Codex app-server started to be asked things. It is asked one thing at a time, each answer waited for, and
 * all of it within the patience given when it was started.
 */
package(headcount) struct CodexAsking
{
    private Asking a;
    private long last;

    /// Start the client and greet it. Throws when it cannot be started or does not answer.
    this(string[string] env, string cwd, string profile, string[] command, Duration patience)
    {
        import headcount.agent.codexturn : codexClient;

        env = env.dup;
        a.inbox = new Inbox;
        auto client = command.length ? typeof(codexClient())(command[0]) : codexClient();
        foreach (name, value; client.env) env[name] = value;
        if (profile.length) env["CODEX_HOME"] = profile;
        a.child = new Child([client.exe] ~ (command.length ? command[1 .. $] : null) ~ ["app-server"], env, cwd, a.inbox);
        a.until = MonoTime.currTime + patience;
        scope (failure) close();
        ask("initialize", Json(["clientInfo": Json(["name": Json("harness"), "title": Json("Harness"), "version": Json("1.0.0")])]));
        a.child.write(`{"method":"initialized"}`);
    }

    /// The client answered a request with an error, rather than going or running out of time.
    static final class Refused : Exception
    {
        this(string msg) @safe pure nothrow
        {
            super(msg);
        }
    }

    /// What the client answers a request with. Throws `Refused` with what it refuses with, or when it goes or the time is up.
    Json ask(string method, Json params)
    {
        const id = ++last;
        a.child.write(Json(["id": Json(id), "method": Json(method), "params": params]).toString);
        const reply = a.answer((m) => at(m, "id").type == Json.Type.int_ && at(m, "id").get!long == id && at(m, "method").type == Json.Type.undefined);
        const refused = at(reply, "error");
        if (refused.type != Json.Type.undefined) throw new Refused(method ~ ": " ~ (text(at(refused, "message")).length ? text(at(refused, "message")) : refused.toString));
        return at(reply, "result");
    }

    void close()
    {
        if (a.child is null) return;
        a.inbox.close();
        a.child.kill();
        a.child.finish();
        a.child = null;
    }
}

/**
 * Ask Claude Code about the account `env` signs in as. `profile` is the directory of its sign-in, empty for
 * the machine's own.
 */
UsageReading readClaude(string[string] env, string cwd, string profile, string[] command = ["claude"])
{
    env = env.dup;
    env["CLAUDE_CODE_ENTRYPOINT"] = "sdk-ts";
    if (profile.length) env["CLAUDE_CONFIG_DIR"] = profile;
    Asking a;
    a.inbox = new Inbox;
    try a.child = new Child(command ~ ["--output-format", "stream-json", "--input-format", "stream-json", "--verbose", "--setting-sources", ""], env, cwd, a.inbox);
    catch (Exception e) return noReading("Claude Code could not be started: " ~ e.msg);
    scope (exit)
    {
        a.inbox.close();
        a.child.kill();
        a.child.finish();
    }
    a.until = MonoTime.currTime + PATIENCE;
    // A session never given a prompt answers what it is asked and spends nothing.
    Json ask(string id, Json request)
    {
        a.child.write(Json(["type": Json("control_request"), "request_id": Json(id), "request": request]).toString);
        const reply = at(a.answer((m) => text(at(m, "type")) == "control_response" && text(at(at(m, "response"), "request_id")) == id), "response");
        if (text(at(reply, "subtype")) == "error") throw new Exception(text(at(reply, "error")).length ? text(at(reply, "error")) : "the client refused");
        return at(reply, "response");
    }

    try
    {
        const opened = ask("open", Json(["subtype": Json("initialize"), "hooks": Json.emptyObject]));
        return claudeReading(opened, ask("usage", Json(["subtype": Json("get_usage"), "skip_behaviors": Json(true)])));
    }
    catch (Exception e) return noReading(e.msg);
}

/// Ask the Codex client about the account `env` signs in as.
UsageReading readCodex(string[string] env, string cwd, string profile, string[] command = null)
{
    CodexAsking a;
    try a = CodexAsking(env, cwd, profile, command, PATIENCE);
    catch (Exception e) return noReading(e.msg);
    scope (exit) a.close();
    Json ask(string method, Json params) => a.ask(method, params);

    try
    {
        const account = at(ask("account/read", Json.emptyObject), "account");
        if (account.type != Json.Type.object) return noReading("Not signed in");
        // Its limits and its models are read where they can be: an account without either still has a reading.
        Json limits;
        try limits = ask("account/rateLimits/read", Json.emptyObject);
        catch (Exception) {}
        Json[] models;
        try
        {
            string cursor;
            string[] seen;
            do
            {
                auto params = Json(["includeHidden": Json(false)]);
                if (cursor.length) params["cursor"] = Json(cursor);
                auto page = ask("model/list", params);
                if (at(page, "data").type == Json.Type.array)
                    foreach (m; at(page, "data")) models ~= m;
                seen ~= cursor;
                cursor = text(at(page, "nextCursor"));
            }
            while (cursor.length && !seen.canFind(cursor));
        }
        catch (Exception) {}
        return codexReading(account, limits, models);
    }
    catch (Exception e) return noReading(e.msg);
}

// ── Antigravity ──

// The efforts agy names a model's variants by.
private immutable string[] AGY_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * The models `agy models` lists, one to a line: "<id>\t<name>", with an effort as the ID's ending. Each is kept as agy
 * names it, since that is what a session selects, and each model with several efforts is listed once more by itself
 * with the efforts it comes in.
 */
Model[] agyModels(string listed)
{
    import std.algorithm : endsWith, filter;
    import std.regex : ctRegex, matchFirst, replaceFirst;
    import std.string : lineSplitter, split;

    Model[] models, bases;
    foreach (line; listed.lineSplitter)
    {
        auto cells = line.split("\t");
        if (cells.length < 2) continue;
        const id = cells[0].strip, name = cells[1].strip;
        if (id.matchFirst(ctRegex!`^[A-Za-z0-9][\w.:/-]*$`).empty || models.any!(m => m.id == id)) continue;
        models ~= Model(id, known(name));
        foreach (effort; AGY_EFFORTS)
        {
            if (!id.endsWith("-" ~ effort)) continue;
            const base = id[0 .. $ - effort.length - 1];
            if (!bases.any!(m => m.id == base)) bases ~= Model(base, known(name.replaceFirst(ctRegex!`\s*\([^)]*\)\s*$`, "")));
            foreach (ref m; bases)
                if (m.id == base) m.effort_levels ~= effort;
        }
    }
    foreach (ref base; bases)
    {
        if (models.any!(m => m.id == base.id)) continue;
        const offered = base.effort_levels;
        base.effort_levels = AGY_EFFORTS.filter!(e => offered.canFind(e)).map!(e => e.idup).array;
        models ~= base;
    }
    return models;
}

/**
 * Put into a reading what `agy usage --json` says: groups of models, each with a weekly and a 5-hour quota given as the
 * fraction left. A fraction that is missing or makes no sense is unknown, never unused. Returns why there is none.
 */
string agyQuota(string answer, ref UsageReading r)
{
    import std.algorithm : filter;
    import std.math : round;
    import std.regex : ctRegex, replaceFirst;
    import std.string : split;
    import headcount.agent.account : QuotaGroup;
    import headcount.db : parseTime;

    Json body;
    try body = parseJsonString(answer);
    catch (Exception) return "agy usage returned unreadable JSON";
    const groups = at(at(at(body, "command"), "data"), "groups");
    if (groups.type != Json.Type.array) return "agy usage reported no quota groups";
    foreach (g; groups.get!(Json[]))
    {
        const name = text(at(g, "name")).length ? text(at(g, "name")) : "Unnamed group";
        // "Models within this group: A, B" gives the display names the quota covers.
        const covered = text(at(g, "description")).replaceFirst(ctRegex!`^.*?:\s*`, "").split(",").map!(s => s.strip).filter!(s => s.length).array;
        if (at(g, "buckets").type != Json.Type.array) continue;
        foreach (b; at(g, "buckets").get!(Json[]))
        {
            const window = text(at(b, "window")).length ? text(at(b, "window")) : "unknown";
            // The window is in the key, so that one ID can never stand for two of them.
            const key = "gemini:" ~ (text(at(b, "id")).length ? text(at(b, "id")) : name) ~ ":" ~ window;
            const left = number(at(b, "remaining_fraction"));
            const reset = parseTime(text(at(b, "reset_time")));
            UsageWindow w;
            w.key = key;
            if (window == "weekly") w.duration_ms = WEEK_MS;
            else if (window == "5h") w.duration_ms = 5 * 3_600_000L;
            w.label = name ~ ": " ~ (text(at(b, "name")).length ? text(at(b, "name")).replaceFirst(ctRegex!(`\s*Remaining$`, "i"), "") : window);
            if (!left.isNull && left.get >= 0 && left.get <= 1) w.used_pct = round((1 - left.get) * 1000) / 10;
            if (!reset.isNull) w.resets_at = reset.get.timestamp;
            r.windows ~= w;
            r.quota_groups ~= QuotaGroup(key, name, covered.dup);
        }
    }
    return null;
}

// A question to Antigravity's client: one run of it, which answers and ends.
private struct Question
{
    Inbox inbox;
    Child child;

    this(string[] command, string[string] env, string cwd)
    {
        inbox = new Inbox;
        child = new Child(command, env, cwd, inbox);
    }

    string answer(MonoTime until, out string error)
    {
        import std.algorithm : filter, startsWith;
        import std.regex : ctRegex, matchFirst, replaceFirst;
        import std.string : lineSplitter;

        string said;
        for (;;)
        {
            const left = until - MonoTime.currTime;
            auto heard = left > Duration.zero ? inbox.take(left) : Heard(Heard.Kind.nothing);
            if (heard.kind == Heard.Kind.line) said ~= heard.text ~ "\n";
            else if (heard.kind == Heard.Kind.gone) break;
            else
            {
                error = "agy did not answer in time";
                return null;
            }
        }
        const status = child.finish();
        if (status == 0) return said;
        const complaint = child.complaint;
        foreach (line; (complaint.length ? complaint : said).lineSplitter.map!(l => l.strip.replaceFirst(ctRegex!(`^Error:\s*`, "i"), ""))
                .filter!(l => l.length && !l.startsWith("Fetching"))) error = line;
        if (!error.matchFirst(ctRegex!(`sign in`, "i")).empty) error = "Not signed in";
        if (!error.length) error = "agy exited with " ~ status.to!string;
        return null;
    }

    void close()
    {
        if (child is null) return;
        inbox.close();
        child.kill();
        child.finish();
    }
}

/// Ask Antigravity's client about the sign-in in `profile`, or this machine's own. It names no account and no plan.
UsageReading readAntigravity(string[string] env, string cwd, string profile, string[] command = null)
{
    import headcount.agent.account : MissingFigure;
    import headcount.agent.antigravityturn : agyCommand;

    env = env.dup;
    if (profile.length) env["USERPROFILE"] = env["HOME"] = profile;

    Question models, usage;
    scope (exit)
    {
        models.close();
        usage.close();
    }
    try
    {
        if (!command.length) command = agyCommand(env);
        const until = MonoTime.currTime + 60.seconds;
        models = Question(command ~ ["models"], env, cwd);
        usage = Question(command ~ ["usage", "--json"], env, cwd);
        string error;
        const listed = models.answer(until, error);
        if (error.length) return noReading(error);
        UsageReading r;
        r.models = agyModels(listed);
        if (!r.models.length) return noReading("agy reported no models");
        const quota = usage.answer(until, error);
        if (!error.length) error = agyQuota(quota, r);
        // An account whose quota cannot be read still has its models.
        if (error.length) r.unavailable = [MissingFigure("quota", "agy usage failed: " ~ error)];
        r.not_applicable = [MissingFigure("credits", "subscription quota. An Antigravity plan has weekly and 5-hour limits, not a credit balance.")];
        r.note = "Quota from agy usage; per-turn tokens are recorded with each session.";
        r.ok = true;
        r.checked_at = now();
        return r;
    }
    catch (Exception e) return noReading("agy could not start: " ~ e.msg);
}

/// Ask Antigravity's client only how much is left of the weekly limits of the sign-in in `profile`, or of this machine's own.
WeeklyRead readAntigravityWeekly(string[string] env, string cwd, string profile, string[] command = null)
{
    import headcount.agent.antigravityturn : agyCommand;

    env = env.dup;
    if (profile.length) env["USERPROFILE"] = env["HOME"] = profile;
    Question usage;
    scope (exit) usage.close();
    try
    {
        if (!command.length) command = agyCommand(env);
        usage = Question(command ~ ["usage", "--json"], env, cwd);
        string error;
        const said = usage.answer(MonoTime.currTime + 60.seconds, error);
        return error.length ? WeeklyRead(null, error) : weeklyRead(said);
    }
    catch (Exception e) return WeeklyRead(null, "agy could not start: " ~ e.msg);
}

/// Ask Google which models an API key may use. A key's quota and balance are shown only in Google's own console.
UsageReading readGeminiKey(string key, imported!"headcount.forge.http".Wire wire = null)
{
    import std.array : join, replace, split;
    import std.regex : ctRegex, replaceFirst;
    import std.uri : encodeComponent;
    import headcount.agent.account : MissingFigure;
    import headcount.forge.http : Ask, Network;

    enum MOST_PAGES = 20;
    // Whatever Google answers is shown to people: never with the key in it.
    UsageReading refused(string why) => noReading(why.replace(key, "[key]").split.join(" "));

    if (wire is null) wire = new Network;
    UsageReading r;
    try
    {
        string page;
        for (int n = 0;; n++)
        {
            if (n == MOST_PAGES) return refused("Gemini model list did not end within " ~ MOST_PAGES.to!string ~ " pages");
            // The key goes in a header, so that it is in no address that could be written down.
            Ask ask = {url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000" ~ (page.length ? "&pageToken=" ~ encodeComponent(page) : ""),
                headers: ["x-goog-api-key": key, "accept": "application/json"], timeout: 30.seconds};
            auto answer = wire.send(ask);
            Json body;
            try body = parseJsonString(answer.body);
            catch (Exception) {}
            if (answer.status != 200)
            {
                const error = at(body, "error");
                return refused("Gemini API HTTP " ~ answer.status.to!string ~ (text(at(error, "status")).length ? " " ~ text(at(error, "status")) ~ ":" : "")
                    ~ (text(at(error, "message")).length ? " " ~ text(at(error, "message")) : ""));
            }
            const models = at(body, "models");
            if (body.type != Json.Type.object || (models.type != Json.Type.array && models.type != Json.Type.undefined)) return refused("Gemini API returned an unreadable model list");
            if (models.type == Json.Type.array)
                foreach (m; models.get!(Json[]))
                {
                    const methods = at(m, "supportedGenerationMethods");
                    const id = text(at(m, "name")).replaceFirst(ctRegex!`^models/`, "");
                    if (!id.length || methods.type != Json.Type.array || !methods.get!(Json[]).any!(x => text(x) == "generateContent") || r.models.any!(x => x.id == id)) continue;
                    r.models ~= Model(id, known(text(at(m, "displayName"))));
                }
            const next = text(at(body, "nextPageToken"));
            if (!next.length) break;
            if (next == page) return refused("Gemini API repeated a page token");
            page = next;
        }
    }
    catch (Exception e) return refused("Gemini API unreachable: " ~ e.msg);
    r.ok = true;
    r.checked_at = now();
    r.plan = "Gemini API key";
    r.unavailable = [
        MissingFigure("quota", "The Gemini API reports no rate-limit usage or remaining quota to an API key. Limits apply per Google Cloud project; see Google AI Studio."),
        MissingFigure("credits", "Prepaid credit balance and spend are shown only in Google AI Studio and Cloud Billing; no API-key endpoint reports them."),
        MissingFigure("tokens", "No harness sessions run on a Gemini API key, so the ledger records no tokens for it."),
    ];
    r.note = "Model list only. Quota, credit balance and token usage are unavailable for Gemini API keys; agent sessions run on agy sign-ins, not API keys.";
    return r;
}

unittest
{
    import std.algorithm : canFind;
    import headcount.forge.http : Answer, Ask, Wire;

    // agy's models: each as it names it, and each with several efforts once more by itself.
    auto models = agyModels("Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\ngemini-4-neon-low\tGemini Neon (Low)\n"
        ~ "gemini-pro-orchestrator\tOrchestrator (Carbon)\ngemini-4-neon-low\tAgain\n-bad\tBad\n");
    assert(models.map!(m => m.id).array == ["gemini-4-neon-high", "gemini-4-neon-low", "gemini-pro-orchestrator", "gemini-4-neon"]);
    assert(models[3].name.get == "Gemini Neon" && models[3].effort_levels == ["low", "high"] && models[2].name.get == "Orchestrator (Carbon)" && !models[0].effort_levels.length);

    // Its quota: what is left becomes what is used, and what it does not say stays unknown.
    UsageReading r;
    assert(agyQuota(`{"command":{"data":{"groups":[{"name":"Gemini Models","description":"Models within this group: Gemini Neon, Orchestrator (Carbon)","buckets":[
        {"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.6539,"reset_time":"2026-12-29T05:32:52Z"},
        {"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":7}]},
        {"name":"Claude and GPT models","buckets":[{"id":"3p-weekly","window":"weekly","remaining_fraction":0}]}]}}}`, r) is null);
    assert(r.windows.map!(w => w.key.get).array == ["gemini:gemini-weekly:weekly", "gemini:gemini-5h:5h", "gemini:3p-weekly:weekly"]);
    assert(r.windows[0].used_pct.get == 34.6 && r.windows[0].weekly && r.windows[0].label == "Gemini Models: Weekly Limit" && r.windows[0].resets_at.get == "2026-12-29T05:32:52.000Z");
    assert(r.windows[1].used_pct.isNull && r.windows[1].resets_at.isNull && r.windows[2].used_pct.get == 100 && r.windows[2].label == "Claude and GPT models: weekly");
    assert(r.quota_groups[0].models == ["Gemini Neon", "Orchestrator (Carbon)"] && !r.quota_groups[2].models.length);
    assert(agyQuota("no", r) == "agy usage returned unreadable JSON" && agyQuota("{}", r) == "agy usage reported no quota groups");

    // A client that refuses says why, and one that is not there cannot be started.
    version (Windows) string[] refuses = ["cmd", "/c", "echo Error: Please sign in to continue 1>&2& exit /b 1&"];
    else string[] refuses = ["sh", "-c", "echo 'Error: Please sign in to continue' 1>&2; exit 1"];
    assert(readAntigravity(null, ".", null, refuses).error.get == "Not signed in");
    assert(readAntigravity(null, ".", null, ["no-such-client-here"]).error.get.canFind("agy could not start"));
    assert(readAntigravityWeekly(null, ".", null, refuses).error == "Not signed in" && readAntigravityWeekly(null, ".", null, ["no-such-client-here"]).error.canFind("agy could not start"));

    // An API key's models are read page by page, and the key is in no address and no error.
    static final class Pages : Wire
    {
        string[] asked;
        int status = 200;

        Answer send(Ask ask)
        {
            asked ~= ask.url;
            assert(ask.headers["x-goog-api-key"] == "k3y" && !ask.url.canFind("k3y"));
            if (status != 200) return Answer(status, null, `{"error":{"status":"INVALID","message":"Bad key k3y"}}`);
            return Answer(200, null, ask.url.canFind("pageToken") ? `{"models":[{"name":"models/gemini-5","displayName":"Gemini 5","supportedGenerationMethods":["generateContent"]}]}`
                    : `{"nextPageToken":"a b","models":[{"name":"models/gemini-4","supportedGenerationMethods":["generateContent"]},{"name":"models/embed","supportedGenerationMethods":["embedContent"]}]}`);
        }

        void stream(Ask, scope bool delegate(const Answer), scope void delegate(const(ubyte)[])) {}
    }

    auto wire = new Pages;
    auto read = readGeminiKey("k3y", wire);
    assert(read.ok && read.models.map!(m => m.id).array == ["gemini-4", "gemini-5"] && read.unavailable.length == 3 && wire.asked[1].canFind("pageToken=a%20b"));
    wire.status = 400;
    assert(readGeminiKey("k3y", wire).error.get == "Gemini API HTTP 400 INVALID: Bad key [key]");
}

unittest
{
    // What Claude Code says of an account on a plan.
    auto opened = parseJsonString(`{"account":{"email":"a@example.com","organization":"Org","subscriptionType":"Claude Max"},"models":[
        {"value":"default","resolvedModel":"claude-opus-5-5","description":"Opus 5.5 · Best"},
        {"value":"opus","resolvedModel":"claude-opus-5-5","displayName":"Opus 5.5","supportsEffort":true,"supportedEffortLevels":["low","high"]},
        {"value":"opus-again","resolvedModel":"claude-opus-5-5","displayName":"Again"},
        {"value":"haiku","displayName":"Haiku","supportsEffort":false,"supportedEffortLevels":["low"]}]}`);
    auto usage = parseJsonString(`{"subscription_type":"max","rate_limits_available":true,"rate_limits":{
        "five_hour":{"utilization":16,"utilization_precise":15.2,"resets_at":"2026-12-22T12:10:00+00:00"},"seven_day":{"utilization":72,"resets_at":null},"seven_day_opus":null,
        "model_scoped":[{"display_name":"Fable","model":"claude-fable-5-2","utilization":3}],"extra_usage":{"is_enabled":true,"utilization":50}}}`);
    auto r = claudeReading(opened, usage);
    assert(r.ok && r.identity.get == "a@example.com" && r.plan.get == "max" && r.default_model.get == "claude-opus-5-5" && r.note.isNull && r.checked_at.length);
    assert(r.windows.map!(w => w.key.get).array == ["claude:five_hour", "claude:seven_day", "claude:model:claude-fable-5-2", "claude:extra_usage"]);
    assert(r.windows[0].used_pct.get == 15.2 && r.windows[0].duration_ms.get == 18_000_000 && r.windows[0].resets_at.get == "2026-12-22T12:10:00+00:00" && r.windows[0].label == "5-hour");
    assert(r.windows[1].used_pct.get == 72 && r.windows[1].weekly && r.windows[1].resets_at.isNull && r.windows[2].duration_ms.isNull && r.windows[2].label == "Fable");
    assert(r.models.map!(m => m.id).array == ["claude-opus-5-5", "haiku"] && r.models[0].effort_levels == ["low", "high"] && r.models[0].name.get == "Opus 5.5" && !r.models[1].effort_levels.length);
    // An API key has no plan limits, and its default may only be described.
    r = claudeReading(parseJsonString(`{"account":{"organization":"Org","apiKeySource":"env"},"models":[{"value":"default","description":"Sonnet 5.5 | Fast"}]}`), parseJsonString(`{"rate_limits":null}`));
    assert(r.identity.get == "Org" && r.plan.get == "API key" && r.default_model.get == "Sonnet 5.5" && !r.windows.length
        && r.note.get == "Plan limits do not apply to this account (API key or third-party provider)");
    // Neither a sign-in nor a key; a key alone; another provider, which has its own.
    foreach (account, ok; [`{"tokenSource":"none","apiProvider":"firstParty"}`: false, `{"tokenSource":"none","apiKeySource":"ANTHROPIC_API_KEY","apiProvider":"firstParty"}`: true,
        `{"tokenSource":"CLAUDE_CODE_OAUTH_TOKEN","apiProvider":"firstParty"}`: true, `{"apiProvider":"bedrock"}`: true])
    {
        const said = claudeReading(parseJsonString(`{"account":` ~ account ~ `}`), parseJsonString(`{"rate_limits_available":false}`));
        assert(said.ok == ok && (ok || said.error.get == "Not signed in"), account);
    }

    // What Codex says.
    auto limits = parseJsonString(`{"rateLimitsByLimitId":{"codex":{"primary":{"usedPercent":12.5,"windowDurationMins":300,"resetsAt":1800000000},
        "secondary":{"usedPercent":40,"windowDurationMins":10080,"resetsAt":null},"rateLimitReachedType":"weekly_limit","credits":{"hasCredits":true,"unlimited":false,"balance":"12"}},
        "other":{"limitName":"Spark","primary":{"usedPercent":1,"windowDurationMins":4320}}}}`);
    auto listed = parseJsonString(`[{"id":"gpt-new","displayName":"New","isDefault":true,"supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"high"}],"defaultReasoningEffort":"low"},
        {"model":"gpt-old"},{"id":"gpt-hidden","hidden":true}]`).get!(Json[]);
    r = codexReading(parseJsonString(`{"email":"b@example.com","type":"chatgpt","planType":"pro"}`), limits, listed);
    assert(r.ok && r.identity.get == "b@example.com" && r.plan.get == "pro" && r.default_model.get == "gpt-new" && r.note.get == "weekly limit; credits 12");
    assert(r.windows.map!(w => w.key.get).array == ["codex:codex:primary:300", "codex:codex:secondary:10080", "codex:other:primary:4320"]);
    assert(r.windows[0].label == "5-hour" && r.windows[0].used_pct.get == 12.5 && r.windows[0].resets_at.get == "2027-01-15T08:00:00.000Z" && r.windows[1].weekly && r.windows[1].resets_at.isNull
        && r.windows[2].label == "Spark, 3-day");
    assert(r.models.map!(m => m.id).array == ["gpt-new", "gpt-old"] && r.models[0].isDefault && r.models[0].effort_levels == ["low", "high"] && r.models[0].default_effort.get == "low");
    // An older client reports its one limit unkeyed; no account is no sign-in.
    r = codexReading(parseJsonString(`{"type":"apiKey"}`), parseJsonString(`{"rateLimits":{"primary":{"usedPercent":5,"windowDurationMins":0}}}`), null);
    assert(r.identity.get == "apiKey" && r.plan.get == "apiKey" && r.windows[0].key.get == "codex:codex:primary:unknown" && r.windows[0].label == "Limit" && r.note.isNull);
    r = codexReading(Json(null), Json.undefined, null);
    assert(!r.ok && r.error.get == "Not signed in");

    // A client that cannot be started gives no reading, and says why.
    r = readClaude(null, ".", null, ["no-such-claude-client"]);
    assert(!r.ok && r.error.get.length && r.checked_at.length);

    // Against the real clients, when asked for. Neither spends anything.
    import std.process : environment;

    if (environment.get("HEADCOUNT_LIVE_READINGS", "").length)
    {
        import std.stdio : writeln;

        auto claude = readClaude(environment.toAA, ".", null);
        writeln("live Claude reading: ok=", claude.ok, " plan=", claude.plan, " windows=", claude.windows.length, " models=", claude.models.length, " default=", claude.default_model, " ", claude.error);
        auto codex = readCodex(environment.toAA, ".", null);
        writeln("live Codex reading: ok=", codex.ok, " plan=", codex.plan, " windows=", codex.windows.length, " models=", codex.models.length, " default=", codex.default_model, " ", codex.error);
        assert(claude.ok && claude.models.length && codex.ok && codex.models.length);
    }
}

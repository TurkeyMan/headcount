/**
 * Antigravity (agy) as an agent backend, under the provider name "gemini". An account is either a Gemini API key,
 * which lists models and usage only, or an agy sign-in. One sign-in has two quotas, one for Google's own models
 * and one for third-party models, so it is registered as two account records: the primary stands for Google's
 * quota and a companion for the third-party one. A model runs on the record whose quota it draws on.
 */
module headcount.agent.antigravity;

import std.algorithm : any, canFind, filter, map;
import std.array : array;
import std.conv : to;
import std.regex : ctRegex, matchFirst, replaceFirst;
import std.datetime.systime : SysTime;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.agent;
import headcount.rawjson : Raw;
import headcount.agent.planuse : ALLOCATION_VERSION, WeeklyRead;
import headcount.db : DB, found, now;
import headcount.company.types : AccountId, fail;

/// The two quotas of one sign-in.
enum Bucket : string
{
    google = "gemini",
    thirdParty = "3p",
}

/// A sign-in's companion record is named after its primary.
private enum COMPANION_SUFFIX = "-3p";

final class Antigravity : AgentBackend
{
    override string id() const
    {
        return "gemini";
    }

    override string label() const
    {
        return "Gemini";
    }

    override string maker() const
    {
        return "Google";
    }

    override Warmth cacheWarmth(const Turn[] calls, AccountKind kind, SysTime now) const
    {
        return observed(calls, "Gemini (Antigravity): cache retention is unpublished; no warmth is estimated.");
    }

    /// agy can search the web by itself, and a full-access shell uses the host's network: nothing is enforced.
    override NetworkAccess network(const Access may) const
    {
        import headcount.company.types : CodexSandbox;

        return NetworkAccess(may.network, may.network.get(true), Enforcement.none, !may.shell.asked.isNull && may.shell.asked.get == CodexSandbox.full
                ? "Gemini Full access: shell uses the host network; agy may auto-approve web searches"
                : "Gemini Confined: native tool requests denied; agy may auto-approve web searches");
    }

    override string shellNotice(Shell shell) const
    {
        import headcount.company.types : CodexSandbox;

        return "## Tools\n" ~ (!shell.asked.isNull && shell.asked.get == CodexSandbox.full
                ? "Gemini (agy) Full access approves native shell and file requests. Commands start in the session home and inherit the host account’s filesystem and network access."
                : "Gemini (agy) Confined denies native tool permission requests.") ~ " Antigravity may auto-approve workspace reads and web searches without asking Headcount.";
    }

    override AccountKind defaultKind() const
    {
        return AccountKind.apiKey;
    }

    override string credential(AccountKind kind) const
    {
        return kind == AccountKind.apiKey ? "a Gemini API key" : "an Antigravity sign-in";
    }

    /// agy keeps its sign-in under the home directory; a profile is a home of its own.
    override string signIn(const Account a) const
    {
        final switch (a.kind)
        {
        case AccountKind.machine: return "agy login";
        case AccountKind.profile: return "$env:USERPROFILE='" ~ a.value ~ "'; $env:HOME='" ~ a.value ~ "'; agy login";
        case AccountKind.apiKey: return "set " ~ a.value ~ " where the host runs";
        }
    }

    override string exampleKeyVariable() const
    {
        return "GEMINI_API_KEY_TEAM_B";
    }

    override string noRuntimeReason(AccountKind kind) const
    {
        final switch (kind)
        {
        case AccountKind.machine: return null;
        case AccountKind.apiKey:
            return "Gemini API-key accounts list models and usage only; register an Antigravity CLI (agy) sign-in to run agents";
        // Two different sign-ins have not yet been shown to stay apart, so only the machine's own runs.
        case AccountKind.profile:
            return "separate Antigravity profiles list models and usage only; they are not yet qualified to run agents. Use this machine's own agy sign-in";
        }
    }

    override bool listsExternals() const
    {
        return true;
    }

    /// Both records of a sign-in are asked the same client: a session belongs to the one whose quota its model draws on, and to either when the client does not say.
    override External[] externals(const Account a, string[string] env, string cwd, string only = null) const
    {
        import headcount.agent.antigravitysessions : antigravityExternals;

        return antigravityExternals(env, cwd, only).filter!(x => !x.model.length || modelBucket(x.model) == bucketOf(a)).array;
    }

    override bool tellsSessions() const
    {
        return true;
    }

    override Told told(const Account a, string[string] env, string id) const
    {
        import headcount.agent.antigravitysessions : antigravityHistory;

        auto session = antigravityHistory(env, id);
        if (modelBucket(session.model) != bucketOf(a)) session.model = null;
        return session;
    }

    /// Google's model families. An account's own catalogue decides what it offers, which can include other vendors' models.
    override bool claims(string model) const
    {
        return !model.matchFirst(ctRegex!(`^(models/)?(gemini|gemma|learnlm)`, "i")).empty;
    }

    override bool fits(string model, const string[] catalogue = null) const
    {
        return !model.length || (catalogue.length ? catalogue.canFind(model) : claims(model));
    }

    override bool catalogueKeyed() const
    {
        return true;
    }

    /// The same model ID on the other record of a sign-in is a different execution route.
    override bool offers(const Account a, string model, Nullable!UsageReading usage) const
    {
        const read = !usage.isNull && usage.get.ok;
        if (splitsQuota(a.kind))
        {
            if (modelBucket(model, usage) != bucketOf(a)) return false;
            if (!read) return true;
        }
        return fits(model, read ? usage.get.models.map!(m => m.id).array : null);
    }

    override bool acceptsDefaultModel(const Account a, string model, Nullable!UsageReading usage) const
    {
        return splitsQuota(a.kind) ? modelBucket(model, usage) == bucketOf(a) : fits(model);
    }

    override string noDefaultModel() const
    {
        return "Gemini API-key accounts have no default model: no agent session runs on them.";
    }

    override Model[] catalogue(Model[] models) const
    {
        return markAliases(models);
    }

    /// An agy sign-in, as opposed to an API key.
    override bool splitsQuota(AccountKind kind) const
    {
        return kind != AccountKind.apiKey;
    }

    /// Only a group shown to cover the model guards it.
    override bool guards(const UsageReading u, string windowKey, string model) const
    {
        return covers(u, windowKey, model) == Covers.yes;
    }

    override bool untouchedHasNoReset() const
    {
        return true;
    }

    /// Each quota group has its own weekly limit; one counts for a model only when the group is shown to cover it.
    override WeeklyLimits weeklyLimits(const UsageReading u, string model) const
    {
        WeeklyLimits limits;
        bool unverified;
        foreach (w; u.windows)
        {
            if (!w.weekly) continue;
            const c = covers(u, w.key.get(""), model);
            if (c == Covers.yes) limits.windows ~= cast(UsageWindow) w;
            else if (c == Covers.unknown) unverified = true;
        }
        if (unverified && !limits.windows.length) limits.unclear = "weekly model applicability is ambiguous";
        return limits;
    }

    /// A sign-in runs its own default model, then the first it lists.
    override Nullable!string modelWhenUnnamed(const Account a, Nullable!UsageReading usage) const
    {
        if (!splitsQuota(a.kind)) return Nullable!string.init;
        if (a.default_model.get("").length) return Nullable!string(a.default_model.get);
        if (usage.isNull) return Nullable!string.init;
        if (usage.get.default_model.get("").length) return Nullable!string(usage.get.default_model.get);
        foreach (m; usage.get.models)
            if (m.isDefault) return Nullable!string(m.id);
        return usage.get.models.length ? Nullable!string(usage.get.models[0].id) : Nullable!string.init;
    }

    override bool routes(const Account a, string model, Nullable!UsageReading usage) const
    {
        return !splitsQuota(a.kind) || modelBucket(model, usage) == bucketOf(a);
    }

    // Its entries carry no id of the host's: the text is the first thing the user said after the record's end when it was sent.
    override string placed(const Sending sent, string mark, bool told) const
    {
        import std.uuid : randomUUID;

        return `{"runtime":"gemini","seq":` ~ sent.seq.to!string ~ `,"d":"` ~ randomUUID().toString ~ `"}`;
    }

    override bool landable(const RecordLine l, ref long[string] counted, out Landable found) const
    {
        if (l.src != "gemini" || !l.e.isObject || l.e["role"].str != "user" || l.e["kind"].str != "text" || l.e["seeded"].truthy) return false;
        found = Landable("gemini", "g:" ~ l.seq.to!string, l.nid, null, l.seq);
        return true;
    }

    override string landingOf(const Landable[] among, const Raw place, const bool[string] taken) const
    {
        const after = place["seq"].text.to!long;
        foreach (c; among)
            if (c.src == "gemini" && c.at > after && c.origin !in taken) return c.origin;
        return null;
    }

    // The host writes these entries itself as each turn runs, already in the shape of the history.
    private static final class Lines : Reader
    {
        private immutable bool seeded;

        this(bool seeded)
        {
            this.seeded = seeded;
        }

        bool read(const RecordLine l, ref Turnlet[] seen)
        {
            if (!l.e.isObject || (!seeded && l.e["seeded"].truthy)) return false;
            const kind = l.e["kind"].str, role = l.e["role"].str;
            if (kind == "text" && (role == "user" || role == "assistant")) seen ~= Turnlet.said(role, l.e["text"].str("")).from("g:" ~ l.seq.to!string);
            else if (kind == "call") seen ~= Turnlet.call(l.e["id"].str(""), l.e["name"].str("tool"), l.e["input"].str(""));
            else if (kind == "result") seen ~= Turnlet.result(l.e["id"].str(""), l.e["name"].str("tool"), l.e["output"].str(""));
            return false;
        }
    }

    override Reader reader(bool seeded, bool whole) const
    {
        return new Lines(seeded);
    }

    override bool historyInPrompt() const
    {
        return true;
    }

    override LiveTurn turn(TurnSpec spec, TurnSink sink) const
    {
        import headcount.agent.antigravityturn : AntigravityRun;

        return new AntigravityRun(spec, sink);
    }

    // The runtime answers a spent quota with a reply of its own, ending in a line such as "⚠️ Individual quota reached. Resets in 2h13m5s."
    override Nullable!QuotaRefusal quotaRefusal(string reply, SysTime at) const
    {
        import core.time : seconds;
        import std.algorithm : skipOver, startsWith;
        import std.ascii : isAlphaNum;
        import std.conv : to;
        import std.string : lastIndexOf, strip;
        import headcount.db : timestamp;

        enum SAID = "Individual quota reached";
        const text = reply.strip;
        auto line = text[text.lastIndexOf('\n') + 1 .. $].strip;
        if (!line.skipOver("⚠")) return Nullable!QuotaRefusal.init;
        line.skipOver("\uFE0F");
        line = line.strip;
        if (!line.startsWith(SAID) || (line.length > SAID.length && (isAlphaNum(line[SAID.length]) || line[SAID.length] == '_'))) return Nullable!QuotaRefusal.init;
        auto refusal = QuotaRefusal(SAID);
        auto left = line.matchFirst(ctRegex!`Resets in (?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?`);
        if (!left.empty)
        {
            long n(size_t i) => left[i].length ? left[i].to!long : 0;
            const total = ((n(1) * 24 + n(2)) * 60 + n(3)) * 60 + n(4);
            if (total > 0) refusal.until = timestamp(at + total.seconds);
        }
        return Nullable!QuotaRefusal(refusal);
    }

    override string sharedSignIn(const Account a) const
    {
        return signInKey(a);
    }

    override UsageReading ownPart(const Account a, UsageReading whole) const
    {
        return splitsQuota(a.kind) ? share(whole, bucketOf(a)) : whole;
    }

    override UsageReading reading(const Account a, string[string] env, string cwd) const
    {
        import std.process : environment;
        import headcount.agent.readings : noReading, readAntigravity, readGeminiKey;

        if (a.kind != AccountKind.apiKey) return readAntigravity(env, cwd, a.kind == AccountKind.profile ? profileDir(a) : null);
        // The key is the host's alone, so it is not in what a client is run with.
        const key = environment.get(a.value, "");
        return key.length ? readGeminiKey(key) : noReading(`account "` ~ a.name ~ `" expects the environment variable ` ~ a.value ~ ", which is not set where the host runs");
    }

    override WeeklyRead weekly(const Account a, string[string] env, string cwd) const
    {
        import headcount.agent.readings : readAntigravityWeekly;

        return readAntigravityWeekly(env, cwd, a.kind == AccountKind.profile ? profileDir(a) : null);
    }

    override void checkRegistration(DB db, string name, AccountKind kind) const
    {
        if (splitsQuota(kind) && db.get("SELECT 1 FROM accounts WHERE name=?", name ~ COMPANION_SUFFIX).found)
            fail("Account " ~ name ~ COMPANION_SUFFIX ~ " is already in use. Choose a different Antigravity account name.");
    }

    override void registered(DB db, const Account a) const
    {
        if (splitsQuota(a.kind)) addCompanion(db, a, a.name ~ COMPANION_SUFFIX);
    }

    /// The companion follows its primary's sign-in, and its reading of the old one is dropped.
    override void repointed(DB db, const Account existing, AccountKind kind, string value) const
    {
        if (splitsQuota(kind) && existing.value != value)
            db.run("UPDATE accounts SET kind=?, value=?, usage_json=NULL, usage_at=NULL WHERE parent_account_id=?", kind, value, existing.id);
    }

    override CompanionRename[] backfillCompanions(DB db) const
    {
        import std.conv : to;

        CompanionRename[] renamed;
        foreach (primary; db.list!Account(`SELECT * FROM accounts a WHERE provider='gemini' AND kind IN ('default','config_dir')
            AND parent_account_id IS NULL AND NOT EXISTS (SELECT 1 FROM accounts child WHERE child.parent_account_id=a.id) ORDER BY id`))
        {
            auto usual = primary.name ~ COMPANION_SUFFIX, name = usual;
            for (int n = 2; db.get("SELECT 1 FROM accounts WHERE name=?", name).found; n++) name = usual ~ "-" ~ n.to!string;
            addCompanion(db, primary, name, true);
            if (name != usual) renamed ~= CompanionRename(primary, name, usual);
        }
        return renamed;
    }

    override string configureOnPrimary(string primary) const
    {
        return "Configure the Antigravity sign-in and Google plan on " ~ primary ~ ".";
    }

    override string removeWithPrimary(string primary) const
    {
        return "Remove " ~ primary ~ " to remove both Antigravity quota accounts.";
    }

    override Account sanitized(Account a) const
    {
        return splitsQuota(a.kind) ? withoutForeignUsage(a) : a;
    }

    /// A Google plan belongs to a sign-in only. It prices usage that starts after it is set.
    override PlanSetting checkPlan(AccountKind kind, string plan, Nullable!double usdMonth) const
    {
        return splitsQuota(kind) ? .checkPlan(plan, usdMonth) : super.checkPlan(kind, plan, usdMonth);
    }

    override bool planned(AccountKind kind) const
    {
        return splitsQuota(kind);
    }

    override Nullable!Plan plan(const Account a) const
    {
        return splitsQuota(a.kind) ? resolvePlan(a.plan, a.plan_usd_month) : Nullable!Plan.init;
    }

    override void describe(const Account a, ref AccountView view, string parent) const
    {
        if (!splitsQuota(a.kind)) return;
        view.quota_bucket = cast(string) bucketOf(a);
        if (parent.length) view.parent_account = parent;
    }

    override bool installed() const
    {
        import std.process : environment;
        import headcount.agent.antigravityturn : agyCommand;

        try return agyCommand(environment.toAA).length > 0;
        catch (Exception) return false;
    }

    override string machineSignInNote() const
    {
        return "This machine's own Antigravity CLI (agy) sign-in";
    }

    /// An existing account may already use the name (such as a Gemini API key): it is left alone and this one takes the next free name.
    override string[] machineAccountNames() const
    {
        return ["gemini", "agy", "gemini-agy"];
    }

    override string spareMachineAccountName(int n) const
    {
        import std.conv : to;

        return "gemini-agy-" ~ (n + 1).to!string;
    }
}

/// Account records for one machine sign-in or one profile share quota probes and conversations.
string signInKey(const Account a)
{
    import std.path : absolutePath, buildNormalizedPath;
    import std.uni : toLower;

    if (a.kind != AccountKind.profile) return "machine";
    auto dir = buildNormalizedPath(absolutePath(a.value));
    version (Windows) dir = dir.toLower;
    return "profile:" ~ dir;
}

/// The quota an account record stands for.
Bucket bucketOf(const Account a)
{
    return a.parent_account_id.isNull ? Bucket.google : Bucket.thirdParty;
}

// The quota a usage window or quota group belongs to, by its key.
private Nullable!Bucket keyBucket(string key)
{
    if (!key.matchFirst(ctRegex!`^gemini:3p(?:[-:]|$)`).empty) return Nullable!Bucket(Bucket.thirdParty);
    if (!key.matchFirst(ctRegex!`^gemini:gemini(?:[-:]|$)`).empty) return Nullable!Bucket(Bucket.google);
    return Nullable!Bucket.init;
}

/// Whether a quota group's window counts a model.
enum Covers
{
    yes,
    no,
    unknown, /// the reading does not name the group's models, or the model's display name
}

/// A group lists its models by display name. A group or a name the reading does not give leaves the answer unknown, which never excludes a model nor counts as its quota.
Covers covers(const UsageReading u, string windowKey, string model)
{
    string name;
    bool named;
    foreach (m; u.models)
        if (model.length && m.id == model && !m.name.isNull)
        {
            name = m.name.get.replaceFirst(ctRegex!`\s*\([^)]*\)\s*$`, "");
            named = true;
        }
    foreach (g; u.quota_groups)
        if (g.key == windowKey) return !g.models.length || !named ? Covers.unknown : g.models.canFind(name) ? Covers.yes : Covers.no;
    return Covers.unknown;
}

/// The quota a model draws on: the quota group that lists it, else what its name suggests. Null when neither says.
Nullable!Bucket modelBucket(string id, Nullable!UsageReading usage = Nullable!UsageReading.init)
{
    if (!usage.isNull)
    {
        // Quota groups list models by display name, without the "(preview)" style suffix.
        string name;
        foreach (m; usage.get.models)
            if (m.id == id) name = m.name.get("").replaceFirst(ctRegex!`\s*\([^)]*\)\s*$`, "");
        Bucket[] listedIn;
        if (name.length)
            foreach (g; usage.get.quota_groups)
            {
                auto bucket = keyBucket(g.key);
                if (!bucket.isNull && !listedIn.canFind(bucket.get) && g.models.canFind(name)) listedIn ~= bucket.get;
            }
        if (listedIn.length == 1) return Nullable!Bucket(listedIn[0]);
        if (listedIn.length > 1) return Nullable!Bucket.init;
    }
    if (!id.matchFirst(ctRegex!(`^(claude|gpt)(?:-|$)`, "i")).empty) return Nullable!Bucket(Bucket.thirdParty);
    if (!id.matchFirst(ctRegex!(`^(gemini|orchestrator)(?:-|$)`, "i")).empty) return Nullable!Bucket(Bucket.google);
    return Nullable!Bucket.init;
}

/// The part of a sign-in's reading that belongs to one quota.
UsageReading share(UsageReading usage, Bucket bucket)
{
    auto whole = Nullable!UsageReading(usage);
    bool mine(string model)
    {
        return modelBucket(model, whole) == bucket;
    }

    auto r = usage;
    r.models = usage.models.filter!(m => mine(m.id)).array;
    r.windows = usage.windows.filter!(w => keyBucket(w.key.get("")) == bucket).array;
    r.quota_groups = usage.quota_groups.filter!(g => keyBucket(g.key) == bucket).array;
    if (!r.default_model.isNull && !r.lists(r.default_model.get)) r.default_model.nullify();
    r.model_first_seen = null;
    foreach (model, at; usage.model_first_seen)
        if (mine(model)) r.model_first_seen[model] = at;
    return r;
}

/**
 * Earlier versions copied one quota's successful reading over the other record. Such a reading is cut down to the
 * record's own quota and marked as never refreshed, so the other quota's figures are not shown or selected on.
 */
private Account withoutForeignUsage(Account a)
{
    import std.algorithm : startsWith;

    auto stored = a.usage;
    if (stored.isNull || !stored.get.ok) return a;
    auto usage = stored.get;
    // A reading of another vendor's account, which one version stored here by mistake: only a hold is this record's own.
    if (usage.windows.any!(w => agentBackends.any!(b => b.id != a.provider && w.key.get("").startsWith(b.id ~ ":"))))
    {
        UsageReading held;
        held.setHolds(usage.holds);
        a.usage_at.nullify();
        if (usage.holds.length) a.usage_json = held.toJson;
        else a.usage_json.nullify();
        return a;
    }
    const own = bucketOf(a), other = own == Bucket.google ? Bucket.thirdParty : Bucket.google;
    if (!usage.windows.any!(w => keyBucket(w.key.get("")) == other) && !usage.quota_groups.any!(g => keyBucket(g.key) == other)
        && !usage.models.any!(m => modelBucket(m.id, stored) == other)) return a;

    a.usage_at.nullify();
    auto valid = share(usage, own);
    if (valid.windows.length || valid.models.length) a.usage_json = valid.toJson;
    else if (usage.holds.length)
    {
        // Nothing of its own was read, but a hold on the sign-in still stands.
        UsageReading held;
        held.setHolds(usage.holds);
        a.usage_json = held.toJson;
    }
    else a.usage_json.nullify();
    return a;
}

/**
 * Add a sign-in's companion record. With `backfill`, for a sign-in that was in use before companions existed, the
 * reading is split between the two and current preferences for third-party models move to the companion.
 * Historical rows keep their account.
 */
private void addCompanion(DB db, const Account primary, string name, bool backfill = false)
{
    const id = AccountId(db.insertAccount(name, primary.provider, primary.kind, primary.value, "", now()));
    db.run("UPDATE accounts SET parent_account_id=? WHERE id=?", primary.id, id);
    if (!backfill) return;

    auto usage = primary.usage;
    const fallback = primary.default_model.get("");
    // Whether a setting that names this model (or none, meaning the account's default) belongs on the companion.
    bool moves(Json model)
    {
        const m = model.type == Json.Type.string && model.get!string.length ? model.get!string : fallback;
        return m.length && modelBucket(m, usage) == Bucket.thirdParty;
    }

    if (!usage.isNull)
    {
        auto unheld = usage.get;
        unheld.setHolds(null);
        db.run("UPDATE accounts SET usage_json=?, usage_at=? WHERE id=?", share(unheld, Bucket.thirdParty).toJson, primary.usage_at, id);
        db.run("UPDATE accounts SET usage_json=? WHERE id=?", share(usage.get, Bucket.google).toJson, primary.id);
    }
    if (fallback.length && moves(Json(fallback)))
    {
        db.run("UPDATE accounts SET default_model=? WHERE id=?", fallback, id);
        db.run("UPDATE accounts SET default_model=NULL WHERE id=?", primary.id);
    }

    foreach (role; db.all("SELECT * FROM positions WHERE account_id=? OR json_valid(worker_model_pairs)", primary.id))
    {
        const move = role["account_id"] == primary.id.value && moves(role["model"]);
        auto pairs = role["worker_model_pairs"].type == Json.Type.string ? parseJsonString(role["worker_model_pairs"].get!string).get!(Json[]) : null;
        bool changed;
        foreach (ref pair; pairs)
            if (pair["account_id"] == primary.id.value && moves(pair["model"]))
            {
                pair["account_id"] = id.toJson;
                pair["account"] = name;
                changed = true;
            }
        if (move || changed)
            db.run("UPDATE positions SET account_id=?, worker_model_pairs=? WHERE id=?", move ? id.toJson : role["account_id"], Json(pairs).toString(), role["id"]);
    }

    foreach (person; db.all("SELECT id, model FROM staff WHERE account_id=?", primary.id))
        if (moves(person["model"])) db.run("UPDATE staff SET account_id=? WHERE id=?", id, person["id"]);

    foreach (session; db.all("SELECT * FROM sessions WHERE status IN ('queued','running','idle') AND (account_id=? OR json_valid(switch_json))", primary.id))
    {
        const move = session["account_id"] == primary.id.value && moves(session["model"]);
        auto change = session["switch_json"].type == Json.Type.string ? parseJsonString(session["switch_json"].get!string) : Json.emptyObject;
        bool changed;
        // A swap or handover in flight names its target; a target that names no account or model keeps the session's.
        foreach (field; ["pending", "handover"])
        {
            auto target = change[field];
            if (target.type != Json.Type.object) continue;
            auto model = target["model"].type == Json.Type.undefined ? session["model"] : target["model"];
            auto account = target["account_id"].type == Json.Type.int_ ? target["account_id"] : session["account_id"];
            if (account == primary.id.value && moves(model))
            {
                target["account_id"] = id.toJson;
                changed = true;
            }
        }
        if (move || changed)
            db.run("UPDATE sessions SET account_id=?, switch_json=? WHERE id=?", move ? id.toJson : session["account_id"],
                changed ? Json(change.toString()) : session["switch_json"], session["id"]);
    }
}

/**
 * Marks combined IDs that a catalogue also offers as a base model plus effort ("gemini-4-neon-high" when
 * "gemini-4-neon" lists "high"), so pickers show the base model with an effort control instead. Only exact pairs in
 * the same catalogue are marked. The catalogue keeps every ID, so a saved combined ID still resolves.
 */
private Model[] markAliases(Model[] models)
{
    auto marked = models.dup;
    foreach (ref m; marked)
    {
        if (m.effort_levels.length) continue;
        search: foreach (base; models)
            foreach (effort; base.effort_levels)
                if (m.id == base.id ~ "-" ~ effort)
                {
                    m.alias_of = ModelAlias(base.id, effort);
                    break search;
                }
    }
    return marked;
}

/// The Google plans a sign-in may name. US list prices per month; Free is a known $0.
immutable PLANS = [
    Plan("free", "Free", 0), Plan("ai-plus", "Google AI Plus", 4.99), Plan("ai-pro", "Google AI Pro", 19.99),
    Plan("ai-ultra-5x", "Google AI Ultra 5x", 99.99), Plan("ai-ultra-20x", "Google AI Ultra 20x", 199.99),
];
/// Where those prices were read, and when.
enum PLAN_SOURCE = "https://gemini.google/us/subscriptions/", PLAN_CHECKED = "2026-12-16";
/// A plan with a monthly price of its own.
enum CUSTOM_PLAN = "custom";

/// How a turn's share of a plan is worked out (`planuse`), in words.
enum ALLOCATION_METHOD = "Estimated subscription allocation, not a bill. Weekly amount = monthly plan price × 12/52, split 50/50 between the Gemini and the Claude/GPT weekly limits (a Headcount assumption). "
    ~ "Each cluster of overlapping turns on one sign-in is charged the change in each weekly fraction between agreeing quota probes taken before its first turn and after its last, "
    ~ "shared between its turns by tokens (input + cache reads + output). Conflicting, failed or missing probe reads, resets, rising fractions, turns without token counts or records and abandoned clusters leave turns unestimated, never zero. "
    ~ "Assumes nothing else used the sign-in during the cluster. 5-hour limits and paid credit overages are excluded. The price is the plan set on the account when the cluster started.";

/// Turns that share one outcome of estimation: "estimated", "partial", "unestimated" or "pending".
struct PlanTurns
{
    long turns;
    Nullable!double usd;
    string status;
    Nullable!string reason;
}

/// What a set of turns drew from their sign-ins' plans. Never a bill: the counts say how much is covered.
struct PlanEstimate
{
    static struct Partial
    {
        long turns;
        Nullable!double usd;
    }

    Nullable!double usd; /// fully estimated turns only; null when there are none
    long turns, estimated_turns, partial_turns;
    Nullable!double partial_usd; /// the measured part of partial turns, never in the headline
    Partial[string] partials; /// by what was measured and what withheld
    long unestimated_turns, pending_turns, conflict_turns;
    long[string] reasons; /// why turns went unestimated
    string allocation_version = ALLOCATION_VERSION, method = ALLOCATION_METHOD, plan_source = PLAN_SOURCE, plans_checked = PLAN_CHECKED;
}

/// Total the estimates of many turns.
PlanEstimate summarize(const PlanTurns[] rows)
{
    PlanEstimate e;
    double whole = 0, part = 0;
    bool anyWhole, anyPart;
    foreach (r; rows)
    {
        e.turns += r.turns;
        if (!r.reason.isNull && r.reason.get.canFind("conflict")) e.conflict_turns += r.turns;
        switch (r.status)
        {
        case "estimated":
            e.estimated_turns += r.turns;
            if (!r.usd.isNull)
            {
                whole += r.usd.get;
                anyWhole = true;
            }
            break;
        case "partial":
            e.partial_turns += r.turns;
            const key = r.reason.get("partial");
            if (key !in e.partials) e.partials[key] = PlanEstimate.Partial.init;
            e.partials[key].turns += r.turns;
            if (!r.usd.isNull)
            {
                part += r.usd.get;
                anyPart = true;
                e.partials[key].usd = e.partials[key].usd.get(0) + r.usd.get;
            }
            break;
        case "unestimated":
            e.unestimated_turns += r.turns;
            if (!r.reason.isNull && r.reason.get.length) e.reasons[r.reason.get] += r.turns;
            break;
        case "pending":
            e.pending_turns += r.turns;
            break;
        default:
        }
    }
    if (e.estimated_turns && anyWhole) e.usd = whole;
    if (anyPart) e.partial_usd = part;
    return e;
}

unittest
{
    alias N = Nullable!double, S = Nullable!string;
    auto e = summarize([PlanTurns(2, N(1.5), "estimated"), PlanTurns(1, N(0.25), "partial", S("measured Gemini; withheld Claude (conflict)")),
        PlanTurns(3, N.init, "unestimated", S("not measured")), PlanTurns(1, N.init, "pending")]);
    assert(e.usd.get == 1.5 && e.turns == 7 && e.estimated_turns == 2 && e.partial_turns == 1 && e.partial_usd.get == 0.25 && e.unestimated_turns == 3
        && e.pending_turns == 1 && e.conflict_turns == 1 && e.reasons == ["not measured": 3L] && e.partials.length == 1);
    assert(summarize([PlanTurns(1, N(2), "partial")]).usd.isNull && summarize(null).turns == 0);
}

/// The plan a stored setting names: a preset, or custom with its own monthly price. Null when it names none.
Nullable!Plan resolvePlan(Nullable!string plan, Nullable!double usdMonth)
{
    import std.math : isFinite;

    if (plan.get("") == CUSTOM_PLAN)
        return !usdMonth.isNull && usdMonth.get.isFinite && usdMonth.get >= 0 ? Nullable!Plan(Plan(CUSTOM_PLAN, "Custom", usdMonth.get, true))
            : Nullable!Plan.init;
    foreach (p; PLANS)
        if (p.id == plan.get("")) return Nullable!Plan(p);
    return Nullable!Plan.init;
}

/// Validate a plan setting: empty clears it; custom needs a finite, non-negative monthly price under $100k, kept to the cent.
private PlanSetting checkPlan(string plan, Nullable!double usdMonth)
{
    import std.array : join;
    import std.math : isFinite, round;

    if (!plan.length) return PlanSetting.init;
    if (plan == CUSTOM_PLAN)
    {
        if (usdMonth.isNull || !usdMonth.get.isFinite || usdMonth.get < 0 || usdMonth.get >= 100_000)
            fail("A custom plan needs its monthly price in USD (0 or more).");
        return PlanSetting(Nullable!string(plan), Nullable!double(round(usdMonth.get * 100) / 100));
    }
    if (!PLANS.any!(p => p.id == plan))
        fail(`Unknown plan "` ~ plan ~ `". Use one of ` ~ PLANS.map!(p => p.id).join(", ") ~ `, or "` ~ CUSTOM_PLAN ~ `" with plan_usd_month.`);
    return PlanSetting(Nullable!string(plan));
}

unittest
{
    import std.exception : assertThrown, collectExceptionMsg;
    import vibe.data.json : deserializeJson;
    import headcount.db : testDb;

    auto usage = deserializeJson!UsageReading(parseJsonString(`{"ok":true,"checked_at":"2026-12-19T00:00:00.000Z","default_model":"claude-x",
        "models":[{"id":"gemini-4","name":"Gemini 4 (preview)"},{"id":"claude-x","name":"Claude X"},{"id":"mystery","name":"Mystery"}],
        "windows":[{"key":"gemini:gemini-weekly","used_pct":10},{"key":"gemini:3p-weekly","used_pct":20},{"key":"other"}],
        "quota_groups":[{"key":"gemini:gemini-weekly","name":"Gemini","models":["Gemini 4"]},{"key":"gemini:3p-weekly","name":"3P","models":["Claude X","Mystery"]}],
        "model_first_seen":{"gemini-4":null,"claude-x":"2026-12-01T00:00:00.000Z"},"paused_until":"2999-01-01T00:00:00.000Z"}`));
    auto read = Nullable!UsageReading(usage);

    // A model's quota comes from the quota group that lists it, else from its name.
    assert(modelBucket("gemini-4", read) == Bucket.google && modelBucket("mystery", read) == Bucket.thirdParty && modelBucket("mystery").isNull);
    assert(modelBucket("gpt-6") == Bucket.thirdParty && modelBucket("orchestrator") == Bucket.google && modelBucket("claudette").isNull);

    auto third = share(usage, Bucket.thirdParty);
    assert(third.models.length == 2 && third.windows.length == 1 && third.quota_groups.length == 1 && third.default_model.get == "claude-x");
    assert(third.model_first_seen.length == 1 && !third.model_first_seen["claude-x"].isNull);
    auto own = share(usage, Bucket.google);
    assert(own.models.length == 1 && own.default_model.isNull && own.paused_until.get.length);

    auto backend = new Antigravity;
    Account primary;
    primary.id = AccountId(1);
    primary.name = "agy";
    primary.provider = "gemini";
    primary.usage_json = usage.toJson;
    primary.usage_at = "2026-12-19T00:00:00.000Z";
    Account companion = primary;
    companion.parent_account_id = AccountId(1);

    // A stored reading that carries the other quota's figures is cut down to the record's own and marked as never refreshed.
    auto cleaned = backend.sanitized(primary);
    assert(cleaned.usage_at.isNull && cleaned.usage.get.models.length == 1);
    primary.usage_json = own.toJson;
    assert(backend.sanitized(primary).usage_at == primary.usage_at);
    Account key = primary;
    key.kind = AccountKind.apiKey;
    key.usage_json = usage.toJson;
    assert(backend.sanitized(key).usage_json == key.usage_json); // an API key has one quota

    // Another vendor's reading, stored here by mistake, is dropped whole; a hold stays.
    auto foreign = parseJsonString(`{"ok":true,"models":[{"id":"claude-x"}],"windows":[{"key":"claude:five_hour","used_pct":0}]}`);
    Account wrong = companion;
    wrong.usage_json = foreign.toString;
    assert(backend.sanitized(wrong).usage.isNull && backend.sanitized(wrong).usage_at.isNull);
    foreign["paused_until"] = "2999-01-01T00:00:00.000Z";
    wrong.usage_json = foreign.toString;
    assert(!backend.sanitized(wrong).usage.get.ok && backend.sanitized(wrong).usage.get.holds.length == 1 && !backend.sanitized(wrong).usage.get.models.length);

    // Each record of a sign-in is given its own part of the one reading.
    assert(backend.ownPart(companion, usage).models.length == 2 && backend.ownPart(primary, usage).models.length == 1 && backend.ownPart(key, usage).models.length == 3);

    // A model is offered only on the record whose quota it draws on.
    assert(backend.offers(primary, "gemini-4", read) && !backend.offers(primary, "claude-x", read) && backend.offers(companion, "claude-x", read));
    assert(!backend.offers(companion, "claude-y", read) && backend.offers(companion, "claude-y", Nullable!UsageReading.init)); // no reading to say otherwise
    assert(backend.acceptsDefaultModel(companion, "gpt-6", read) && !backend.acceptsDefaultModel(primary, "gpt-6", read));
    assert(backend.signIn(companion) == "agy login" && backend.splitsQuota(AccountKind.machine) && !backend.splitsQuota(AccountKind.apiKey));

    AccountView view;
    backend.describe(companion, view, "agy");
    assert(view.quota_bucket.get == "3p" && view.parent_account.get == "agy");

    auto marked = backend.catalogue([Model("neon", Nullable!string.init, false, ["low", "high"]), Model("neon-high"), Model("neon-max"), Model("argon")]);
    assert(marked[1].alias_of.get == ModelAlias("neon", "high") && marked[0].alias_of.isNull && marked[2].alias_of.isNull);

    Account profileA, profileB;
    profileA.kind = profileB.kind = AccountKind.profile;
    profileA.value = "profiles/a";
    profileB.value = "profiles/b/../a";
    assert(signInKey(primary) == "machine" && signInKey(profileA) == signInKey(profileB));

    // Plans: presets by ID, custom with its price.
    with (AccountKind)
    {
        assert(backend.checkPlan(machine, "", Nullable!double.init) == PlanSetting.init && backend.checkPlan(machine, "ai-plus", Nullable!double.init).plan.get == "ai-plus");
        assert(backend.checkPlan(machine, "custom", Nullable!double(12.345)).usd_month.get == 12.35);
        assertThrown(backend.checkPlan(machine, "custom", Nullable!double(-1)));
        assert(collectExceptionMsg(backend.checkPlan(machine, "gold", Nullable!double.init))
            == `Unknown plan "gold". Use one of free, ai-plus, ai-pro, ai-ultra-5x, ai-ultra-20x, or "custom" with plan_usd_month.`);
        assert(collectExceptionMsg(backend.checkPlan(apiKey, "free", Nullable!double.init)) == "Only Antigravity sign-ins have a Google plan.");
    }
    primary.plan = "ai-pro";
    assert(backend.plan(primary).get.usd_month == 19.99 && backend.plan(key).isNull);
    primary.plan = "custom";
    assert(backend.plan(primary).isNull);
    primary.plan_usd_month = 12.5;
    assert(backend.plan(primary).get.custom);

    // A sign-in from before companions existed gets one: the reading is split and third-party preferences move to it.
    auto db = testDb();
    scope (exit) db.close();
    const id = AccountId(db.insertAccount("agy", "gemini", "default", "", "", now(), Nullable!string("claude-x")));
    db.run("UPDATE accounts SET usage_json=?, usage_at=? WHERE id=?", usage.toJson, "2026-12-19T00:00:00.000Z", id);
    db.run(`INSERT INTO positions (slug,title,kind,account_id,model,worker_model_pairs,created_at) VALUES ('coder','Coder','worker',?,'gemini-4',?,?)`, id,
        Json([Json(["account_id": id.toJson, "account": Json("agy"), "model": Json("claude-x")]),
            Json(["account_id": id.toJson, "account": Json("agy"), "model": Json("gemini-4")])]).toString(), now());
    db.run("INSERT INTO staff (handle,name,kind,account_id,created_at) VALUES ('ada','Ada','agent',?,?)", id, now());
    db.insertAccount("agy-3p", "claude", "default", "", "", now());
    auto renamed = backend.backfillCompanions(db);
    assert(renamed.length == 1 && renamed[0].name == "agy-3p-2" && renamed[0].usual == "agy-3p" && backend.backfillCompanions(db).length == 0);
    auto added = db.one!Account("SELECT * FROM accounts WHERE name='agy-3p-2'").get;
    assert(added.parent_account_id.get == id && added.default_model.get == "claude-x" && added.usage.get.models.length == 2 && added.usage.get.holds.length == 0);
    auto first = db.one!Account("SELECT * FROM accounts WHERE id=?", id).get;
    assert(first.default_model.isNull && first.usage.get.models.length == 1 && first.usage.get.holds.length == 1);
    auto role = db.get("SELECT account_id, worker_model_pairs FROM positions WHERE slug='coder'");
    auto pairs = parseJsonString(role["worker_model_pairs"].get!string);
    assert(role["account_id"] == id.value && pairs[0]["account"] == "agy-3p-2" && pairs[0]["account_id"] == added.id.value && pairs[1]["account"] == "agy");
    assert(db.get("SELECT account_id FROM staff WHERE handle='ada'")["account_id"] == added.id.value); // no model of their own: the old default was third-party

    // Registering a new sign-in adds its companion, unless the name is taken.
    assert(collectExceptionMsg(backend.checkRegistration(db, "agy", AccountKind.machine)) == "Account agy-3p is already in use. Choose a different Antigravity account name.");
    backend.checkRegistration(db, "agy", AccountKind.apiKey);
    const second = AccountId(db.insertAccount("work", "gemini", "config_dir", "profiles/work", "", now()));
    backend.registered(db, db.one!Account("SELECT * FROM accounts WHERE id=?", second).get);
    auto workCompanion = db.one!Account("SELECT * FROM accounts WHERE name='work-3p'").get;
    assert(workCompanion.parent_account_id.get == second && workCompanion.kind == AccountKind.profile && workCompanion.value == "profiles/work");
}

unittest
{
    import std.datetime.date : DateTime;
    import std.datetime.timezone : UTC;

    // Only the runtime's own closing notice counts as a refusal, and it may say when the quota returns.
    const at = SysTime(DateTime(2026, 1, 1, 0, 0, 0), UTC());
    auto agy = new Antigravity;
    assert(agy.quotaRefusal("Working on it.\n\n⚠️ Individual quota reached. Resets in 1d2h3m4s.\n", at).get == QuotaRefusal("Individual quota reached", "2026-01-02T02:03:04.000Z"));
    assert(agy.quotaRefusal("⚠ Individual quota reached", at).get == QuotaRefusal("Individual quota reached"));
    assert(agy.quotaRefusal("Individual quota reached. Resets in 5m.", at).isNull && agy.quotaRefusal("⚠️ Individual quota reached.\nCarrying on.", at).isNull && agy.quotaRefusal("", at).isNull);
}

/// Codex as an agent backend.
module headcount.agent.codex;

import std.algorithm : any, map;
import std.datetime.systime : SysTime;
import std.regex : ctRegex, matchFirst;
import std.typecons : Nullable;

import headcount.agent.sandbox : Sandbox, SHARED_FOLDER;
import headcount.rawjson : Kind, Raw;
import headcount.agent : Access, Account, AccountKind, AgentBackend, agentBackends, External, LiveTurn, RecordLine, Sending, Turnlet, TurnSink, TurnSpec, Enforcement, NetworkAccess, Shell, Turn, UsageReading, UsageWindow, Warmth, WarmthState, WeeklyLimits;

final class Codex : AgentBackend
{
    override string id() const
    {
        return "codex";
    }

    override string label() const
    {
        return "Codex";
    }

    override string maker() const
    {
        return "OpenAI";
    }

    override string defaultProfileDir() const
    {
        import std.path : buildPath;
        import std.process : environment;
        import headcount.agent.profile : userHome;

        const named = environment.get("CODEX_HOME", "");
        return named.length ? named : buildPath(userHome, ".codex");
    }

    /// Codex publishes no retention. A turn that read cache makes the next few minutes a fair guess, never a countdown.
    override Warmth cacheWarmth(const Turn[] calls, AccountKind kind, SysTime now) const
    {
        import core.time : seconds;
        import headcount.agent.session : timeOf;

        enum LIKELY_WARM = 600.seconds;
        auto w = observed(calls, `Codex: retention is unpublished; "likely warm" is a guess for a few minutes after a turn that read cache.`);
        if (calls[0].cache_read.get(0) > 0 && now - timeOf(calls[0].anchor) < LIKELY_WARM) w.state = WarmthState.likelyWarm;
        return w;
    }

    /**
     * The confined sandbox enforces the network: the operator can turn it off for everyone, else the role
     * decides. With full access nothing is enforced, whatever the role says.
     */
    override NetworkAccess network(const Access may) const
    {
        const on = may.network.get(true);
        if (may.shell.fullAccess)
            return NetworkAccess(may.network, true, Enforcement.none, on ? "Network on (full access)" : "Network on: full access, " ~ may.whose ~ " setting not enforced");
        if (!may.shell.networkAllowed) return NetworkAccess(may.network, false, Enforcement.sandbox, "Network off (operator setting)");
        return NetworkAccess(may.network, on, Enforcement.sandbox, on ? "Network on" : "Network off (" ~ may.whose ~ ")");
    }

    override string shellNotice(Shell shell) const
    {
        return "## Shell access\n" ~ (shell.fullAccess
                ? "Codex sandbox: full (danger-full-access). Shells use the host process identity and its ordinary OS access, including files and credentials outside workdirs. "
                    ~ "Harness tool authorization remains separate. Managed policy can still restrict access."
                : "Codex sandbox: confined (workspace-write). Shell writes are restricted by the configured backend policy and workdirs.");
    }

    /// A Codex account is always a sign-in; a profile may itself be signed in with an API key.
    override void checkKind(AccountKind kind) const
    {
        import headcount.company.types : fail;

        if (kind == AccountKind.apiKey)
            fail(`Codex accounts are a sign-in: use kind "default" or "config_dir". To use an API key, sign that profile in with it using the Codex CLI.`);
    }

    // Codex names a rollout rollout-<time>-<thread>.jsonl in dated folders, live or archived: the thread's ID is matched whole.
    override Transcripts transcripts(string session, string home, string profile) const
    {
        import std.algorithm : endsWith;
        import std.file : dirEntries, exists, SpanMode;
        import std.path : baseName, buildPath;

        Transcripts found;
        foreach (sub; ["sessions", "archived_sessions"])
        {
            const dir = buildPath(profile, sub);
            if (!exists(dir)) continue;
            foreach (entry; dirEntries(dir, SpanMode.depth, false))
            {
                const name = baseName(entry.name);
                if (entry.isFile && (name.endsWith("-" ~ session ~ ".jsonl") || name == session ~ ".jsonl")) found.files ~= entry.name;
            }
        }
        return found;
    }

    override bool claims(string model) const
    {
        return !model.matchFirst(ctRegex!(`^(gpt|o\d|codex)`, "i")).empty;
    }

    /// Codex serves models under many names, so anything no other vendor claims is taken to be its own.
    override bool fits(string model, const string[] catalogue = null) const
    {
        return !model.length || !agentBackends.any!(b => b !is this && b.claims(model));
    }

    /// The one weekly limit of a Codex account counts every model.
    override WeeklyLimits weeklyLimits(const UsageReading u, string model) const
    {
        import std.algorithm : filter;
        import std.array : array;
        import std.regex : ctRegex, matchFirst;

        auto weekly = u.windows.filter!(w => w.weekly).map!(w => cast(UsageWindow) w).array;
        if (weekly.length == 1 && !weekly[0].key.get("").matchFirst(ctRegex!`^codex:codex:(primary|secondary):10080$`).empty) return WeeklyLimits(weekly);
        return weekly.length ? WeeklyLimits(null, "weekly model applicability is ambiguous") : WeeklyLimits.init;
    }

    /// The items the model of a thread saw, from the thread's lines of a record. A compaction replaces everything before it.
    static Raw[] items(const RecordLine[] lines, Raw[] before = null)
    {
        Raw[] all = before;
        foreach (l; lines)
        {
            if (l.src != "codex") continue;
            const type = l.e["type"].str;
            if (type == "compacted" && l.e["payload"]["replacement_history"].isArray) all = l.e["payload"]["replacement_history"].array;
            else if (type == "response_item") all ~= l.e["payload"];
        }
        return all;
    }

    /// The text of a message item; null for one a new thread writes for itself: its instructions and its environment.
    static string messageText(Raw item)
    {
        import std.string : strip;
        import headcount.agent.record : asText;

        const role = item["role"].str;
        if (role != "user" && role != "assistant") return null;
        const text = asText(item["content"]);
        if (!text.strip.length) return null;
        if (role == "user" && !text.matchFirst(ctRegex!`^\s*(<environment_context>|<user_instructions>|# AGENTS\.md|<permissions instructions>)`).empty) return null;
        return text;
    }

    /**
     * What a record shows of a thread: the model's items, and where each finished, the actions taken inside another
     * tool call. A compaction replaces the model's history; `whole` keeps what came before it and adds only what the
     * replacement holds that is not already shown, such as Codex's summary.
     */
    private static final class Lines : Reader
    {
        import headcount.agent.record : asText;

        private immutable bool whole;
        private long[string] count; // each thread's own lines so far, numbered as its client wrote them
        private bool[string] called; // the calls shown, for the actions that are also there as a call
        private string[string] names; // the tool each call was made to, for its result
        private size_t[string] held; // how many items were shown under each key, for the copies in a replacement

        this(bool whole)
        {
            this.whole = whole;
        }

        bool read(const RecordLine l, ref Turnlet[] seen)
        {
            import std.conv : to;
            import headcount.agent.codexactions : isNestedAction, nestedTurnlets;

            if (l.src != "codex") return false;
            // History a forked thread brought with it was another thread's lines.
            string origin;
            if (!l.inherited && l.nid.length)
            {
                if (auto n = l.nid in count) ++*n;
                else count[l.nid.idup] = 0;
                origin = l.nid ~ ":" ~ count[l.nid].to!string;
            }
            const type = l.e["type"].str;
            if (type == "compacted" && l.e["payload"]["replacement_history"].isArray)
            {
                auto replacement = l.e["payload"]["replacement_history"].array;
                if (whole) replacement = unshown(replacement);
                else
                {
                    called = null;
                    names = null;
                }
                foreach (i; replacement) show(i, null, seen);
                return !whole;
            }
            if (type == "response_item") show(l.e["payload"], origin, seen);
            else if (isNestedAction(l.e))
            {
                // Each action is shown once. One whose id is a call already shown is that call made directly.
                auto item = l.e["payload"]["item"];
                const id = item["id"].isString ? item["id"].str : item["id"].kind == Kind.none || item["id"].kind == Kind.null_ ? "" : item["id"].text;
                if (!id.length || id in called) return false;
                called[id.idup] = true;
                seen ~= nestedTurnlets(item);
            }
            return false;
        }

        private void show(Raw item, string origin, ref Turnlet[] seen)
        {
            if (whole) held[key(item)]++;
            foreach (t; visibleItems([item], names, [origin]))
            {
                if (t.kind == Turnlet.Kind.call && t.id !in called) called[t.id.idup] = true;
                seen ~= t;
            }
        }

        // The items of a replacement history not already shown. Codex copies the items it keeps into the replacement,
        // so each copy is matched to one earlier item.
        private Raw[] unshown(Raw[] replacement)
        {
            auto copies = held.dup;
            Raw[] added;
            foreach (i; replacement)
            {
                if (auto left = key(i) in copies)
                    if (*left)
                    {
                        --*left;
                        continue;
                    }
                added ~= i;
            }
            return added;
        }

        // What a copy of an item is known by: a message by its role and text, a call or its output by the call, anything
        // else by its JSON. Kept as a hash, for the texts may be long.
        private static string key(Raw i)
        {
            import std.digest.sha : sha1Of;

            const call = i["call_id"];
            const by = i["type"].str == "message" ? "message\0" ~ i["role"].str ~ "\0" ~ asText(i["content"])
                : call.kind != Kind.none && call.kind != Kind.null_ ? i["type"].str ~ "\0" ~ (call.isString ? call.str : call.text) : i.text;
            const hash = sha1Of(by);
            return (cast(const(char)[]) hash[]).idup;
        }
    }

    override Reader reader(bool seeded, bool whole) const
    {
        return new Lines(whole);
    }

    override bool archives() const
    {
        return true;
    }

    override Archived archive(const Account a, string[string] env, string cwd, string session, scope bool delegate() ready) const
    {
        import core.time : seconds;
        import vibe.data.json : Json;
        import headcount.agent : profileDir;
        import headcount.agent.externals : codexArchived;
        import headcount.agent.readings : CodexAsking;

        const profile = a.kind == AccountKind.profile ? profileDir(a) : null;
        auto command = ownCommand(profile, env);
        auto asking = CodexAsking(env, cwd, profile, command, 15.seconds);
        scope (exit) asking.close();
        if (!ready()) return Archived.unconfirmed;
        try asking.ask("thread/archive", Json(["threadId": Json(session)]));
        catch (CodexAsking.Refused e)
        {
            // Codex answers the same for a thread already put away and for one it never had: its archive folder tells them apart.
            if (e.msg.matchFirst(ctRegex!(`no rollout found`, "i")).empty) throw e;
            return codexArchived(profileDir(a), session) ? Archived.archived : Archived.missing;
        }
        return Archived.archived;
    }

    // A forked thread's file names its history in the files of the threads before it.
    override Earlier[] earlier(string file, string profile, string nid) const
    {
        import headcount.agent.codexforks : codexAncestors;

        Earlier[] all;
        foreach (e; codexAncestors(profile.length ? profile : defaultProfileDir(), file, nid)) all ~= Earlier(e.nid, e.at, e.entries, e.files);
        return all;
    }

    override bool carry(string session, string from, string to) const
    {
        import headcount.agent.codexforks : codexCarry;

        return codexCarry(from, to, session);
    }

    // Its entries carry no id of the host's: the text is the first matching thing the user said after the thread's end when it was sent.
    override string placed(const Sending sent, string mark, bool told) const
    {
        import std.conv : to;
        import std.uuid : randomUUID;
        import headcount.agent.record : textSha;
        import headcount.company.types : jsSlice;
        import headcount.rawjson : quoted;

        if (!told || !sent.nid.length) return null;
        // The second hash is of the text's start, as far as a reader of a turn in progress is shown it.
        return `{"runtime":"codex","nid":` ~ quoted(sent.nid) ~ `,"line":` ~ sent.held.to!string ~ `,"sha":"` ~ textSha(sent.text)
            ~ `","head":"` ~ textSha(jsSlice(sent.text, 8_000)) ~ `","d":"` ~ randomUUID().toString ~ `"}`;
    }

    override bool landable(const RecordLine l, ref long[string] counted, out Landable found) const
    {
        import std.conv : to;
        import headcount.agent.record : textSha;

        if (l.src != "codex" || l.inherited) return false;
        auto count = l.nid in counted;
        const at = count is null ? 0 : *count;
        if (count is null) counted[l.nid.idup] = 1; // a copy: a slice would keep the whole text it was read from
        else ++*count;
        if (l.e["type"].str != "response_item" || l.e["payload"]["type"].str != "message" || l.e["payload"]["role"].str != "user") return false;
        const text = messageText(l.e["payload"]);
        if (text is null) return false;
        found = Landable("codex", l.nid ~ ":" ~ at.to!string, l.nid, textSha(text), at);
        return true;
    }

    override string landingOf(const Landable[] among, const Raw place, const bool[string] taken) const
    {
        import std.conv : to;

        const nid = place["nid"].str, from = place["line"].text.to!long, sha = place["sha"].str;
        foreach (c; among)
            if (c.src == "codex" && c.nid == nid && c.at >= from && c.sha == sha && c.origin !in taken) return c.origin;
        return null;
    }

    /// What can be seen of a thread's items.
    static Turnlet[] visibleItems(const Raw[] items)
    {
        string[string] names;
        return visibleItems(items, names);
    }

    /// The same, when the items are a stretch of a longer run: `names` carries the names of the calls seen so far.
    static Turnlet[] visibleItems(const Raw[] items, ref string[string] names, const string[] origins = null)
    {
        import headcount.agent.record : asText;

        Turnlet[] seen;
        foreach (n, i; items)
        {
            const type = i["type"].str;
            switch (type)
            {
            case "message":
                if (auto text = messageText(i)) seen ~= Turnlet.said(i["role"].str, text).from(n < origins.length ? origins[n] : null);
                break;
            case "function_call", "custom_tool_call", "local_shell_call":
                const name = i["namespace"].truthy ? i["namespace"].str ~ "." ~ i["name"].str : i["name"].str("shell");
                const id = i["call_id"].str;
                names[id.idup] = name.idup; // copies: a slice would keep the whole text it was read from
                seen ~= Turnlet.call(id, name, i["arguments"].isString ? i["arguments"].str : i["input"].isString ? i["input"].str : i["action"].exists ? i["action"].text : "{}");
                break;
            case "function_call_output", "custom_tool_call_output", "local_shell_call_output":
                const id = i["call_id"].str;
                const output = i["output"];
                seen ~= Turnlet.result(id, names.get(id, "tool"), asText(output.isObject && output["content"].exists && output["content"].kind != Kind.null_ ? output["content"] : output));
                break;
            case "web_search_call":
                seen ~= Turnlet.call(i["id"].str(""), "web_search", i["action"].exists ? i["action"].text : "{}");
                break;
            default:
            }
        }
        return seen;
    }

    override bool listsExternals() const
    {
        return true;
    }

    override External[] externals(const Account a, string[string] env, string cwd, string only = null) const
    {
        import headcount.agent : profileDir;
        import headcount.agent.externals : codexExternals;

        const profile = a.kind == AccountKind.profile ? profileDir(a) : null;
        auto command = ownCommand(profile, env);
        return codexExternals(env, cwd, profile, only, command);
    }

    override UsageReading reading(const Account a, string[string] env, string cwd) const
    {
        import headcount.agent : profileDir;
        import headcount.agent.readings : noReading, readCodex;

        const profile = a.kind == AccountKind.profile ? profileDir(a) : null;
        string[] command;
        try command = ownCommand(profile, env);
        catch (Exception e) return noReading(e.msg);
        return readCodex(env, cwd, profile, command);
    }

    /**
     * The command that runs Codex for the server itself, and `env` made ready for it; null for the client as it is. Where
     * agents are confined they can write beside the sign-in they share. This client sees its profile and no other files
     * of this user's, so that a link one of them put there leads it nowhere. Throws when that cannot be had: what agents
     * shared may still be there from when it could.
     */
    private string[] ownCommand(string profile, ref string[string] env) const
    {
        version (linux)
        {
            import std.file : exists;
            import std.process : environment;
            import headcount.agent.codexturn : codexClient;
            import headcount.agent.sandbox : agentsConfined, sandboxTrouble;
            import headcount.company.types : fail;

            const root = profile.length ? profile : defaultProfileDir();
            if (!agentsConfined()) return null;
            if (auto why = sandboxTrouble()) fail(why);
            if (!root.exists) return null;
            env = env.length ? env.dup : environment.toAA;
            auto client = codexClient();
            foreach (name, value; client.env) env[name] = value;
            return commandApart(client.exe, root, env);
        }
        else return null;
    }

    override LiveTurn turn(TurnSpec spec, TurnSink sink) const
    {
        import headcount.agent.codexturn : CodexRun;

        if (spec.sight.confined)
        {
            const root = spec.profile.length ? spec.profile : defaultProfileDir;
            spec.sight.needs = (ref box) { seesProfile(box, root); };
        }
        return new CodexRun(spec, sink);
    }

    // A new thread writes its own instructions and environment, so the old thread's copies are left out.
    override string[] carried(const RecordLine[] lines, bool reasoning = true) const
    {
        import headcount.agent.record : asText;

        string[] kept;
        foreach (i; items(lines))
        {
            const type = i["type"].str;
            if (type == "reasoning" && !reasoning) continue;
            if (type == "message")
            {
                const role = i["role"].str;
                if (role == "developer" || role == "system" || (role == "user" && messageText(i) is null && asText(i["content"]).length)) continue;
            }
            kept ~= i.text;
        }
        return kept;
    }

    /// A call is known by its own id and the rest of what the model gave by the item's, which its completion bears too, and may bear first.
    override string streamId(const Raw entry) const
    {
        const p = entry["payload"];
        if (entry["type"].str == "response_item") return p["call_id"].isString ? p["call_id"].str : p["id"].str;
        return p["type"].str == "item_completed" ? p["item"]["id"].str : null;
    }

    override string[] retold(const Turnlet[] history) const
    {
        import vibe.data.json : Json;
        import headcount.agent.record : asDialogue, fitted;

        string[] items;
        foreach (said; fitted(asDialogue(history)))
            items ~= Json(["type": Json("message"), "role": Json(said.role),
                "content": Json([Json(["type": Json(said.role == "user" ? "input_text" : "output_text"), "text": Json(said.text)])])]).toString;
        return items;
    }

    override bool hostDefault() const
    {
        return true;
    }

    override bool sessionTiedToAccount() const
    {
        return true;
    }

    override string hostModelVariable() const
    {
        return "HARNESS_CODEX_MODEL";
    }

    override string signIn(const Account a) const
    {
        final switch (a.kind)
        {
        case AccountKind.machine: return "codex login";
        case AccountKind.profile: return "$env:CODEX_HOME='" ~ a.value ~ "'; codex login";
        case AccountKind.apiKey: return "set " ~ a.value ~ " where the host runs";
        }
    }
}

/// Turns of one model that carry the same share of their cost, summed.
struct TurnGroup
{
    Nullable!string model;
    long turns;
    double weight; /// the share of each turn that counts here
    Nullable!long tokens_in, tokens_out, cache_read, cache_write;
}

struct ApiRates
{
    double input, cached_input, output; /// USD per million tokens
}

struct ModelEstimate
{
    Nullable!string model;
    long turns;
    Nullable!double usd; /// null when the model has no known rate or its turns reported no tokens
    Nullable!ApiRates rates;
    Nullable!string source; /// where the rates are published
}

/**
 * What Codex turns would have cost at API rates. Codex on a subscription reports tokens, not dollars, so
 * this is a repricing for comparison: never a bill, and never what the subscription charged.
 */
struct ApiEstimate
{
    import vibe.data.serialization : embedNullable;

    Nullable!double usd; /// null when nothing could be priced
    bool partial = true;
    long turns, covered_turns, unsupported_turns, missing_token_turns;
    double omitted_write_tokens = 0;
    ModelEstimate[] models;
    string rate_version = API_RATE_VERSION;
    string assumptions = "Hypothetical repricing at 2026-12-12 Standard short-context API rates. Uncached input + cache reads + output only. Cache writes excluded: duration unknown; Codex zero writes may mean unreported. Request context size and processing tier unavailable; long-context/tier adjustments, regional premiums and tools excluded. Historical rates unverified. Not a bill, subscription charge, quota conversion or guaranteed lower bound.";
    string subscription_source = "https://learn.chatgpt.com/docs/pricing";
    @embedNullable Nullable!string scope_; /// what was priced, when the caller names it
}

enum API_RATE_VERSION = "2026-12-12-v1";

/// Standard rates for requests of up to 272K input tokens. Exact model IDs only: an alias is not guessed at.
private immutable ApiRates[string] API_RATES;

shared static this()
{
    API_RATES = [
        "gpt-6-astra": ApiRates(10, 1, 50),
        "gpt-6.1-sol": ApiRates(2, 0.1, 10),
        "gpt-6-sol": ApiRates(2, 0.2, 10),
        "gpt-6.1-terra": ApiRates(1, 0.05, 5),
        "gpt-6-luna": ApiRates(0.1, 0.01, 0.5),
    ];
}

ApiEstimate apiEstimate(const TurnGroup[] groups)
{
    ApiEstimate e;
    double amount = 0;
    size_t priced;
    foreach (g; groups)
    {
        ModelEstimate m = {model: g.model, turns: g.turns};
        e.turns += g.turns;
        if (auto rates = g.model.get("") in API_RATES)
        {
            double subtotal = 0;
            size_t known;
            foreach (i, count; [g.tokens_in, g.cache_read, g.tokens_out])
                if (!count.isNull && count.get >= 0)
                {
                    subtotal += count.get * [rates.input, rates.cached_input, rates.output][i] * g.weight / 1e6;
                    known++;
                }
            if (known) e.covered_turns += g.turns;
            if (known < 3) e.missing_token_turns += g.turns;
            if (known) m.usd = subtotal;
            priced += known;
            amount += subtotal;
            m.rates = *rates;
            m.source = "https://developers.openai.com/api/docs/models/" ~ g.model.get;
        }
        else e.unsupported_turns += g.turns;
        if (g.cache_write.get(0) > 0) e.omitted_write_tokens += g.cache_write.get * g.weight;
        e.models ~= m;
    }
    if (priced) e.usd = amount;
    return e;
}

/**
 * The file a profile's sign-in is kept in, in a folder that agents can share: it holds what Codex needs to renew the
 * sign-in, and nothing else. Codex replaces the file when it does, which it cannot where it is shown the file alone.
 * The first time, the file is moved there, and a link to it left in its place, which Codex follows. Null when nobody is signed in.
 */
private string sharedSignIn(string root)
{
    version (Posix)
    {
        import std.exception : errnoEnforce;
        import std.file : exists, isFile, isSymlink, mkdirRecurse, readLink, remove, rename, symlink;
        import std.path : baseName, buildPath, dirName;
        import std.string : toStringz;
        import core.sys.posix.unistd : link;
        import headcount.agent.profile : canonical;

        static void gone(string path)
        {
            try remove(path);
            catch (Exception) {} // nothing is there
        }

        synchronized
        {
            string at = buildPath(root, "auth.json");
            foreach (_; 0 .. 16)
            {
                bool leads;
                try leads = at.isSymlink;
                catch (Exception) return null; // nothing is there
                const shared_ = buildPath(at.dirName, SHARED_FOLDER, at.baseName);
                if (!leads)
                {
                    if (!at.isFile) return null;
                    const fresh = shared_ ~ ".new", leading = at ~ ".new";
                    mkdirRecurse(shared_.dirName);
                    gone(fresh);
                    gone(leading);
                    // Never without a sign-in in between.
                    errnoEnforce(!link(at.toStringz, fresh.toStringz), "Could not share the Codex sign-in " ~ at);
                    rename(fresh, shared_);
                    symlink(buildPath(SHARED_FOLDER, at.baseName), leading);
                    rename(leading, at);
                    return shared_;
                }
                const to = readLink(at);
                if (to == buildPath(SHARED_FOLDER, at.baseName))
                {
                    // Agents write in the shared folder. A link there is none of Codex's, and goes: who signs in anew would write where it leads.
                    try
                        if (shared_.isSymlink) remove(shared_);
                    catch (Exception) return null; // nothing is there
                    return shared_.exists && shared_.isFile ? shared_ : null;
                }
                const next = buildPath(at.dirName, to);
                at = buildPath(canonical(next.dirName), next.baseName);
            }
        }
    }
    return null;
}

/**
 * What a confined client sees of the profile it signs in from: the sign-in and the settings. The rest is in a profile
 * of its session's own, where the host finds its transcripts: the client keeps databases there of all it has run.
 */
private void seesProfile(ref Sandbox box, string root)
{
    import std.file : exists, write;
    import std.path : baseName, buildPath, dirName;

    const own = box.owns(root, "codex");
    if (const signIn = sharedSignIn(root))
    {
        box.opensAs(signIn.dirName, buildPath(root, SHARED_FOLDER));
        leads(own, "auth.json", buildPath(SHARED_FOLDER, signIn.baseName));
        // Codex holds this one while it renews.
        const lock = buildPath(root, "auth.lock");
        if (!lock.exists) write(lock, "");
        box.opens(lock);
    }
    box.shows(buildPath(root, "config.toml"));
}

// Codex on a profile, the whole of it, with nothing of the user's around it: `Codex.ownCommand`.
version (linux) private string[] commandApart(string client, string root, const string[string] env)
{
    import std.path : dirName;
    import headcount.agent.sandbox : apart;

    // The sign-in may be one that the profile borrows from another.
    const signIn = sharedSignIn(root);
    return apart([client], signIn.length ? [root, signIn.dirName.dirName] : [root], null, root, env);
}

// Have a name in a session's own folder lead to another.
private void leads(string folder, string name, string target)
{
    version (Posix)
    {
        import std.file : exists, FileException, isDir, isSymlink, readLink, remove, rmdirRecurse, symlink;
        import std.path : buildPath;

        const path = buildPath(folder, name);
        try
        {
            if (path.isSymlink && readLink(path) == target) return;
            if (!path.isSymlink && path.isDir) rmdirRecurse(path);
            else remove(path);
        }
        catch (FileException) {} // nothing is there
        symlink(target, path);
    }
}

version (linux) unittest
{
    import std.algorithm : any;
    import std.file : dirEntries, exists, isSymlink, mkdirRecurse, readText, remove, rmdirRecurse, SpanMode, symlink, write;
    import std.path : baseName, buildPath;
    import std.string : strip;

    import headcount.agent.sandbox : confined, ownProfile, sandboxTrouble, Sight;
    import headcount.process : run, Start;

    if (sandboxTrouble().length) return;
    const top = "/var/tmp/headcount-codex-profiles";
    if (top.exists) rmdirRecurse(top);
    scope (exit) rmdirRecurse(top);
    const user = buildPath(top, "user"), root = buildPath(user, ".codex"), ada = buildPath(top, "S-1-ada"), bob = buildPath(top, "S-1_ada");
    mkdirRecurse(buildPath(root, "sessions"));
    write(buildPath(root, "config.toml"), "the user's");
    write(buildPath(root, "sessions", "rollout-1-x.jsonl"), "another's");
    string[string] env = ["HOME": user, "PATH": "/usr/bin:/bin"];
    string does(string home, string script)
    {
        mkdirRecurse(home);
        auto sight = Sight(true, [home]);
        sight.needs = (ref box) { seesProfile(box, root); };
        const got = run(confined(sight, home, home, env, ["sh", "-c", "cd ~/.codex && " ~ script]), Start(env: env, wholeEnv: true));
        assert(!got.status, script ~ " said: " ~ got.output);
        return got.output.strip;
    }

    // Nobody is signed in yet.
    assert(!does(ada, "cat auth.json 2>/dev/null || true").length && !sharedSignIn(root).length);
    write(buildPath(root, "auth.json"), "first");
    // Two sessions whose homes differ in a sign only: neither finds the other's transcript, nor the user's. Both have the settings.
    does(ada, "mkdir -p sessions/2027 && echo ada > sessions/2027/rollout-2-y.jsonl && test $(cat auth.json) = first");
    assert(!does(bob, "ls -A sessions 2>/dev/null || true").length && does(bob, "cat config.toml; touch config.toml 2>/dev/null || echo refused") == "the user'srefused");
    assert(readText(buildPath(ownProfile(ada, "codex"), "sessions", "2027", "rollout-2-y.jsonl")) == "ada\n");
    // Codex renews as it does: it follows the link, and puts a new file in the old one's place. Everyone has it, whoever is not confined too.
    enum RENEW = "f=$(readlink -f auth.json) && echo second > ${f%/*}/.auth-1 && mv ${f%/*}/.auth-1 $f";
    does(ada, RENEW);
    assert(does(bob, "cat auth.json") == "second" && readText(buildPath(root, "auth.json")) == "second\n" && buildPath(root, "auth.json").isSymlink);
    // While one renews the others wait.
    assert(does(bob, "flock -n auth.lock echo free") == "free");
    // Somebody signs in anew, in a file of its own again.
    remove(buildPath(root, "auth.json"));
    write(buildPath(root, "auth.json"), "third");
    assert(does(bob, "cat auth.json") == "third" && does(ada, "cat auth.json") == "third");
    // What an agent puts in the shared folder leads the server nowhere else, and no other file there.
    mkdirRecurse(buildPath(top, "private"));
    write(buildPath(top, "private", "key"), "untouched");
    does(ada, "rm headcount/auth.json && ln -s " ~ top ~ "/private/key headcount/auth.json");
    string owns(string script)
    {
        const got = run(commandApart("/bin/sh", root, env) ~ ["-c", script], Start(env: env, wholeEnv: true));
        assert(!got.status, script ~ " said: " ~ got.output);
        return got.output.strip;
    }

    // Nor the server's own client, which has the profile and could not follow such a link even if it were put there only then.
    assert(owns("ls -d sessions auth.json; cat auth.json 2>/dev/null; ln -s " ~ top ~ "/private/key headcount/auth.json; cat auth.json 2>/dev/null; ls " ~ top) == "auth.json\nsessions\nuser");
    assert(buildPath(root, "headcount", "auth.json").isSymlink);
    assert(!sharedSignIn(root).length && !buildPath(root, "headcount").dirEntries(SpanMode.shallow).any!(e => e.name.baseName == "auth.json") && !does(bob, "cat auth.json 2>/dev/null || true").length && readText(buildPath(top, "private", "key")) == "untouched" && !buildPath(top, "private", "headcount").exists);
    // A profile may itself borrow another's sign-in by a link.
    remove(buildPath(root, "auth.json"));
    write(buildPath(top, "private", "lent.json"), "fourth");
    symlink("../../private/lent.json", buildPath(root, "auth.json"));
    assert(does(bob, "cat auth.json") == "fourth" && readText(buildPath(top, "private", "lent.json")) == "fourth" && !does(bob, "ls headcount | grep key || true").length);
    assert(owns("cat auth.json") == "fourth");

    // Where agents could be confined before, and after a start of the server cannot be, no client is run on what they shared.
    import std.exception : collectExceptionMsg;
    import headcount.agent : agentBackend;
    import headcount.agent.sandbox : pretendedTrouble;

    pretendedTrouble = "No sandbox today.";
    scope (exit) pretendedTrouble = null;
    auto codex = agentBackend("codex");
    Account shared_ = {name: "x", provider: "codex", kind: AccountKind.profile, value: root};
    assert(codex.reading(shared_, env, top).error.get == pretendedTrouble);
    assert(collectExceptionMsg(codex.externals(shared_, env, top)) == pretendedTrouble);
    assert(collectExceptionMsg(codex.archive(shared_, env, top, "t", () => true)) == pretendedTrouble);
}

unittest
{
    import headcount.agent : agentBackend;
    import headcount.records : parseRecord;

    // A thread's items for a new thread: its instructions and environment are left out, and reasoning when another account is to read it.
    auto lines = parseRecord(`{"seq":1,"at":"t","src":"codex","nid":"a","e":{"type":"response_item","payload":{"type":"message","role":"developer","content":"Rules."}}}
{"seq":2,"at":"t","src":"codex","nid":"a","e":{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>x"}]}}}
{"seq":3,"at":"t","src":"codex","nid":"a","e":{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Hello."}]}}}
{"seq":4,"at":"t","src":"codex","nid":"a","e":{"type":"response_item","payload":{"type":"reasoning","encrypted_content":"zz"}}}
{"seq":5,"at":"t","src":"codex","nid":"a","e":{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Hi."}]}}}
`);
    auto codex = agentBackend("codex");
    auto all = codex.carried(lines), shared_ = codex.carried(lines, false);
    assert(all.length == 3 && shared_.length == 2 && Raw(all[0])["content"].array[0]["text"].str == "Hello." && Raw(all[1])["type"].str == "reasoning" && Raw(shared_[1])["role"].str == "assistant");
    // Another backend's history is retold as plain messages.
    auto told = codex.retold([Turnlet.said("user", "Do it."), Turnlet.call("1", "shell", "ls"), Turnlet.said("assistant", "Done.")]);
    assert(told.length == 2 && Raw(told[0])["content"].array[0]["type"].str == "input_text" && Raw(told[1])["role"].str == "assistant" && Raw(told[1])["content"].array[0]["type"].str == "output_text");
    assert(agentBackend("claude").carried(lines) is null);
}

unittest
{
    import std.algorithm : canFind;
    import std.array : join;
    import std.conv : to;

    import headcount.records : parseRecord;

    static string line(int seq, string e) => `{"seq":` ~ seq.to!string ~ `,"at":"2026-12-22T10:00:00.000Z","src":"codex","nid":"x-1","e":` ~ e ~ "}";
    static string done(string item) => `{"type":"event_msg","payload":{"type":"item_completed","item":` ~ item ~ `}}`;
    const lines = parseRecord([
        line(1, `{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Post it"}]}}`),
        line(2, `{"type":"response_item","payload":{"type":"custom_tool_call","call_id":"e1","name":"exec","input":"post()"}}`),
        // What the script ran, as each finished; the exec call itself is also reported as finished, and one action twice.
        line(3, done(`{"type":"McpToolCall","id":"n1","server":"harness","tool":"conv_post","status":"completed","arguments":{"conversation":"C-1"},"result":{"content":[{"type":"text","text":"Posted"}]}}`)),
        line(4, done(`{"type":"McpToolCall","id":"n1","server":"harness","tool":"conv_post","status":"completed","arguments":{},"result":{}}`)),
        line(5, done(`{"type":"Extension","id":"e1","kind":"exec","status":"completed"}`)),
        line(6, done(`{"type":"AgentMessage","id":"m1","text":"Done"}`)),
        line(7, `{"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"e1","output":"ok"}}`),
        line(8, `{"type":"compacted","payload":{"replacement_history":[{"type":"message","role":"user","content":[{"type":"input_text","text":"Post it"}]},{"type":"message","role":"user","content":[{"type":"input_text","text":"Summary"}]}]}}`),
        line(9, `{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Posted."}]}}`),
    ].join("\n"));
    auto codex = new Codex;

    // The saved record shows everything: the action after its exec, once, and what a compaction replaced, with only what it added.
    assert(codex.visible(lines, true, true) == [Turnlet.said("user", "Post it"), Turnlet.call("e1", "exec", "post()"),
        Turnlet.call("n1", "harness.conv_post", `{"conversation":"C-1"}`), Turnlet.result("n1", "harness.conv_post", "Posted"),
        Turnlet.result("e1", "exec", "ok"), Turnlet.said("user", "Summary"), Turnlet.said("assistant", "Posted.")]);
    // What the model still holds starts at the compaction.
    assert(codex.visible(lines) == [Turnlet.said("user", "Post it"), Turnlet.said("user", "Summary"), Turnlet.said("assistant", "Posted.")]);
    // A thread carried on elsewhere is given the model's items alone, never an action.
    assert(codex.carried(lines).length == 3 && !codex.carried(lines).any!(i => i.canFind("McpToolCall")));

    // A text given to the thread stands at the first matching thing the user said, at or after the line the thread had reached when it was sent.
    import headcount.rawjson : Raw;

    const whole = codex.visible(lines, true, true);
    assert(whole[0].origin == "x-1:0" && !whole[1].origin.length && whole[6].origin == "x-1:8");
    bool[string] taken;
    auto place = Raw.parse(codex.placed(Sending("x-1", 0, 0, "Post it"), null, true));
    assert(place["runtime"].str == "codex" && place["nid"].str == "x-1" && place["line"].text == "0" && place["d"].str.length == 36 && place["sha"].str == place["head"].str);
    assert(codex.landing(lines, place, taken) == "x-1:0");
    // One delivery takes one entry; a text sent after the entry was written, or to another thread, is not there yet.
    taken["x-1:0"] = true;
    assert(codex.landing(lines, place, taken) is null);
    assert(codex.landing(lines, Raw.parse(codex.placed(Sending("x-1", 1, 0, "Post it"), null, true)), null) is null);
    assert(codex.landing(lines, Raw.parse(codex.placed(Sending("x-2", 0, 0, "Post it"), null, true)), null) is null);
    // The turn ending without a word from the client says nothing of where the text went.
    assert(codex.placed(Sending("x-1", 0, 0, "Post it"), null, false) is null && codex.placed(Sending("", 0, 0, "Post it"), null, true) is null);
}

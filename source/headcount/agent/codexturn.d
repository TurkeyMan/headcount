/**
 * A turn in the Codex client.
 *
 * `codex app-server` is spoken to in JSON-RPC, a message a line. A turn opens a thread there (the session's
 * own, or a new one given what the record holds of what went before), starts a turn in it, and hears what
 * the client reports until the turn is over. The client starts the session's tool server itself, as a
 * command it is configured with, so no tool call passes through here.
 *
 * `CodexTurn` is the conversation and knows nothing of processes: it writes lines and hears what its inbox
 * holds. `CodexRun` gives it a client process.
 */
module headcount.agent.codexturn;

import core.time : Duration, MonoTime, msecs, seconds;
import std.algorithm : canFind, endsWith, map, min, sort, startsWith;
import std.array : array, join;
import std.string : strip;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.agent.client : Child, Heard, Inbox;
import headcount.agent.sandbox : confined;
import headcount.agent.session : TurnCache, TurnSpend;
import headcount.agent.turn;
import headcount.company.types : jsLength, jsSlice;

/// The name the session's tools are configured under.
private enum TOOL_SERVER = "harness";
/// The error of a turn the host stopped.
private enum ABORTED = "aborted by host";
/// How long a request is given unless it says otherwise.
private enum PATIENCE = 60.seconds;
/// How long a stopped turn is given to say that it stopped.
private enum STOP_GRACE = 1500.msecs;
/// Items of history given to a thread in one request.
private enum BATCH = 100;

// A member of an object, and nothing of anything else.
private Json at(const Json j, string key) => j.type == Json.Type.object ? cast() j[key] : Json.undefined;
private string text(const Json j) => j.type == Json.Type.string ? j.get!string : null;
private long count(const Json j, string key)
{
    const v = at(j, key);
    return v.type == Json.Type.int_ ? v.get!long : v.type == Json.Type.float_ ? cast(long) v.get!double : 0;
}

private string clip(string s, size_t most) => s.jsLength > most ? s.jsSlice(most) : s;

/// Where the Codex client is, and what its environment must say of how it was installed.
struct CodexClient
{
    string exe;
    string[string] env;
}

// The client that an installed package holds for this machine; none when the package has none.
private Nullable!CodexClient packaged(string root)
{
    import std.file : exists;
    import std.path : buildPath, dirName;

    version (Windows) enum os = "win32", vendor = "pc-windows-msvc", name = "codex.exe";
    else version (OSX) enum os = "darwin", vendor = "apple-darwin", name = "codex";
    else enum os = "linux", vendor = "unknown-linux-musl", name = "codex";
    version (AArch64) enum cpu = "arm64", arch = "aarch64";
    else enum cpu = "x64", arch = "x86_64";
    enum platform = "codex-" ~ os ~ "-" ~ cpu, triple = arch ~ "-" ~ vendor;

    // The package for this machine lies inside the main one, or beside it; older ones carried the client themselves.
    foreach (dir; [buildPath(root, "node_modules", "@openai", platform, "vendor"), buildPath(dirName(root), platform, "vendor"), buildPath(root, "vendor")])
    {
        const exe = buildPath(dir, triple, "bin", name);
        if (exe.exists) return Nullable!CodexClient(CodexClient(exe, ["CODEX_MANAGED_PACKAGE_ROOT": root, "CODEX_MANAGED_BY_NPM": "1"]));
    }
    return Nullable!CodexClient.init;
}

/**
 * Find the Codex client: the one `custom` names, else the first on `path`. An installed package's launcher
 * script only finds the client inside the package and starts it, so the client is started directly.
 */
CodexClient codexClient(string custom, string path)
{
    import std.algorithm : splitter;
    import std.file : exists;
    import std.path : absolutePath, buildPath, dirName, pathSeparator;

    enum MISSING = "The Codex CLI was not found on PATH. Install it or set HARNESS_CODEX_BIN.";
    if (custom.length)
    {
        if (!custom.endsWith(".js")) return CodexClient(custom);
        auto found = packaged(dirName(dirName(absolutePath(custom))));
        if (found.isNull) throw new Exception("HARNESS_CODEX_BIN names a Codex package that holds no client for this machine.");
        return found.get;
    }
    foreach (dir; path.splitter(pathSeparator))
    {
        if (!dir.length) continue;
        version (Windows)
        {
            if (buildPath(dir, "codex.exe").exists) return CodexClient(buildPath(dir, "codex.exe"));
            if (!buildPath(dir, "codex.cmd").exists) continue;
            auto found = packaged(buildPath(dir, "node_modules", "@openai", "codex"));
        }
        else
        {
            import core.stdc.stdlib : free;
            import core.sys.posix.stdlib : realpath;
            import std.string : fromStringz, toStringz;

            const here = buildPath(dir, "codex");
            if (!here.exists) continue;
            auto resolved = realpath(here.toStringz, null);
            if (resolved is null) continue;
            const target = resolved.fromStringz.idup;
            free(resolved);
            if (!target.endsWith(".js")) return CodexClient(here);
            auto found = packaged(dirName(dirName(target)));
        }
        if (!found.isNull) return found.get;
    }
    throw new Exception(MISSING);
}

/// The Codex client this process would run.
CodexClient codexClient()
{
    import std.process : environment;
    import headcount.config : configured;

    return codexClient(configured("HARNESS_CODEX_BIN", ""), environment.get("PATH", ""));
}

/// The client's arguments for a turn: its configuration, which is the same for every turn of the session.
string[] codexArgs(const TurnSpec spec)
{
    // A JSON string or list of strings is the same value in the client's own notation.
    static string value(const string[] list) => Json(list.map!(s => Json(s)).array).toString;
    string[] config;
    if (spec.toolServer.length)
    {
        const server = "mcp_servers." ~ TOOL_SERVER;
        config ~= server ~ ".command=" ~ Json(spec.toolServer[0]).toString;
        config ~= server ~ ".args=" ~ value(spec.toolServer[1 .. $]);
        // The tool server is given what names its session; the agent's shell is given none of it.
        config ~= server ~ ".env_vars=" ~ value(spec.toolEnv.keys.sort.array);
        config ~= server ~ `.default_tools_approval_mode="approve"`;
        config ~= server ~ ".startup_timeout_sec=60";
    }
    config ~= `shell_environment_policy.exclude=["HARNESS_*","HEADCOUNT_*"]`;
    // The guidance is given with the thread: the client is not to read a copy of it from the home as well.
    config ~= "project_doc_max_bytes=0";
    if (spec.confined)
    {
        // On Windows, the sandbox that needs no administrator to set it up.
        version (Windows)
        {
            import headcount.config : configured;

            config ~= "windows.sandbox=" ~ Json(configured("HARNESS_CODEX_WINDOWS_SANDBOX", "unelevated")).toString;
        }
        config ~= "sandbox_workspace_write.network_access=" ~ (spec.network ? "true" : "false");
    }
    return ["app-server"] ~ config.map!(c => ["-c", c]).join;
}

/// The client refused a request, as opposed to never answering it.
final class CodexRefusal : Exception
{
    this(string message)
    {
        super(message);
    }
}

/// What the client's API failures say, which it reports as JSON in a string.
private string failureText(const Json raw)
{
    const said = text(raw);
    if (!said.length) return "turn failed";
    try
    {
        const message = at(at(parseJsonString(said), "error"), "message");
        if (message.type == Json.Type.string) return clip(message.get!string, 400);
    }
    catch (Exception) {}
    return clip(said, 400);
}

/**
 * One turn's conversation with the client.
 */
final class CodexTurn
{
    private TurnSpec spec;
    private TurnSink sink;
    private void delegate(string) write;
    private Heard delegate(Duration) take;

    private long lastId, awaited;
    private Json reply;
    private bool replied;
    private string thread, turn, model, error;
    private bool aborted, stopped, completed, succeeded, gone, leftEarly, transient;
    private ModelChange[] moves; // the client's changes of model that wait for what comes after them
    private bool unrecoverable; // trying the turn again would fail the same way
    private Nullable!TurnLimit limit;
    private Nullable!SafetyStop stop;
    private MonoTime stopBy = MonoTime.max;
    private Json usageFirst, usageLatest;
    private string usageAt;

    // A message put into the turn. The client says only that it took one, never that the model answered it.
    private static struct Put
    {
        string asPrompt;
        long[] chats;
        long receipt;
        bool accepted;
    }

    private Put[] puts;
    private size_t[long] asked; // the puts whose requests are not answered yet

    /// `write` sends the client a line; `take` is the next thing heard, waited for no longer than it is given.
    this(TurnSpec spec, TurnSink sink, void delegate(string) write, Heard delegate(Duration) take)
    {
        this.spec = spec;
        this.sink = sink;
        this.write = write;
        this.take = take;
        model = spec.model;
    }

    /// Hold the turn's conversation, until the turn is over or cannot go on.
    void converse()
    {
        try
        {
            call("initialize", Json(["clientInfo": Json(["name": Json("harness"), "title": Json("Harness"), "version": Json("1.0.0")])]));
            write(`{"method":"initialized"}`);
            if (aborted) throw new Exception(ABORTED);
            const transcript = open();
            // A confined client names the file as it sees it; the host finds it by the session instead.
            sink.started(thread, model, spec.sight.confined ? null : transcript);
            if (aborted) throw new Exception(ABORTED);
            const others = !spec.cwd.length || spec.cwd == spec.home ? spec.additionalDirs : spec.additionalDirs ~ spec.home;
            // Confined by the host already, the client needs a sandbox of its own only to take the network away.
            auto policy = spec.confined && !(spec.sight.confined && spec.network) ? Json(["type": Json("workspaceWrite"), "writableRoots": Json(others.map!(d => Json(d)).array), "networkAccess": Json(spec.network)])
                : Json(["type": Json("dangerFullAccess")]);
            const began = call("turn/start", Json(["threadId": Json(thread), "input": Json([Json(["type": Json("text"), "text": Json(spec.prompt)])]),
                "effort": spec.effort.length ? Json(spec.effort) : Json(null), "sandboxPolicy": policy]));
            turn = text(at(at(began, "turn"), "id"));
            sink.received(0, null);
            while (!completed) attend(MonoTime.max, null);
        }
        catch (Exception e)
        {
            if (!error.length) error = e.msg;
        }
        stopped = true;
    }

    /// The conversation could not be held at all.
    void failed(string why)
    {
        if (!error.length) error = why;
        stopped = true;
    }

    /// Keep a message that never reached the conversation, to be handed back with the result.
    void withhold(string asPrompt, long[] chats)
    {
        if (asPrompt.length) puts ~= Put(asPrompt, chats);
    }

    /// How the turn went. `complaint` is what the client wrote on its error stream.
    TurnResult finish(string complaint = null)
    {
        import std.string : lastIndexOf;

        moved(turn);
        TurnResult r;
        if (aborted)
        {
            // A failure reported late does not replace the host's stop.
            error = ABORTED;
            limit.nullify();
            transient = false;
        }
        else
        {
            if (leftEarly)
            {
                const said = complaint.strip;
                error = "Codex exited unexpectedly: " ~ clip(said[said.lastIndexOf('\n') + 1 .. $], 300);
            }
            if (!unrecoverable && !turn.length && limit.isNull && isLimitError(error)) limit = TurnLimit(reason: clip(error, 160), initialUnanswered: true);
        }
        const answered = succeeded && !error.length;
        r.error = error;
        r.notRetryable = unrecoverable;
        r.completed = answered;
        r.transient = transient || isTransientError(error);
        r.limit = limit;
        if (!aborted) r.stop = stop;
        r.spend = spend(usageFirst, usageLatest);
        r.cache = cache(usageFirst, usageLatest, usageAt);
        foreach (p; puts)
        {
            if (answered && p.accepted) r.answeredChats ~= p.chats;
            else if (p.asPrompt.length) r.unanswered ~= Unanswered(p.asPrompt, p.chats);
        }
        return r;
    }

    // ── threads ──

    // Open the turn's thread and return the file the client writes it to.
    private string open()
    {
        import std.regex : ctRegex, matchFirst;

        auto common = Json(["cwd": Json(spec.cwd.length ? spec.cwd : spec.home), "approvalPolicy": Json("never"),
            "sandbox": Json(spec.confined ? "workspace-write" : "danger-full-access"), "developerInstructions": Json(spec.guidance)]);
        // Named on a resume too, so that the client loads that model's defaults and not the thread's earlier settings.
        if (model.length) common["model"] = Json(model);

        Json opened(string method, Json more)
        {
            auto params = common.clone;
            foreach (string key, value; more) params[key] = value;
            const result = call(method, params);
            // The client reports the model it took when none was named.
            const took = text(at(result, "model")).strip;
            if (!model.length && took.length) common["model"] = Json(model = took);
            return at(result, "thread");
        }

        Json fresh()
        {
            // With no model named the account's own default is asked for: the profile's configured one may not be one this sign-in can use.
            if (!model.length && !spec.clientModel)
            {
                try
                {
                    auto listed = at(call("model/list", Json.emptyObject), "data");
                    if (listed.type == Json.Type.array)
                        foreach (m; listed)
                            if (at(m, "isDefault").type == Json.Type.bool_ && at(m, "isDefault").get!bool && text(at(m, "id")).length)
                            {
                                common["model"] = Json(model = text(at(m, "id")));
                                break;
                            }
                }
                catch (CodexRefusal) {}
            }
            auto t = opened("thread/start", Json.emptyObject);
            thread = text(at(t, "id"));
            if (!thread.length) throw new Exception("Codex started no thread.");
            return t;
        }

        void give(const string[] items)
        {
            for (size_t i = 0; i < items.length; i += BATCH)
                call("thread/inject_items", Json(["threadId": Json(thread), "items": Json(items[i .. min($, i + BATCH)].map!(item => parseJsonString(item)).array)]));
        }

        if (!spec.resume.length)
        {
            auto t = fresh();
            give(spec.history);
            return text(at(t, "path"));
        }
        thread = spec.resume;
        try return text(at(opened("thread/resume", Json(["threadId": Json(thread), "excludeTurns": Json(true)])), "path"));
        catch (CodexRefusal e)
        {
            import std.algorithm : startsWith;

            // A thread of the company's own that the client has archived is taken out again and resumed. Nothing of
            // the session it was taken in from is touched, and the turn is not started twice.
            if (spec.ownedResume && !aborted && e.msg.startsWith("thread/resume: session " ~ thread ~ " is archived."))
            {
                try
                {
                    if (text(at(at(call("thread/unarchive", Json(["threadId": Json(thread)])), "thread"), "id")) != thread) throw new Exception("Codex returned a different thread.");
                    auto back = opened("thread/resume", Json(["threadId": Json(thread), "excludeTurns": Json(true)]));
                    if (text(at(back, "id")) != thread) throw new Exception("Codex resumed a different thread.");
                    return text(at(back, "path"));
                }
                catch (Exception recovery)
                {
                    unrecoverable = true;
                    throw new Exception("Could not resume archived Codex fork " ~ thread ~ ". Unarchive it in its original Codex profile and contact an operator to retry the same Headcount session. "
                        ~ recovery.msg);
                }
            }
            // The client no longer has the thread: carry on in a new one holding what the record has of it.
            if (aborted || e.msg.matchFirst(ctRegex!(`not found|no rollout|unknown thread|does not exist|no such`, "i")).empty) throw e;
            const items = sink.recall(thread);
            if (!items.length) throw e;
            auto t = fresh();
            give(items);
            return text(at(t, "path"));
        }
    }

    // ── the wire ──

    // Ask the client for something and wait for its answer, hearing whatever else arrives meanwhile.
    private Json call(string method, Json params, Duration atMost = PATIENCE)
    {
        const id = ++lastId;
        awaited = id;
        replied = false;
        write(Json(["id": Json(id), "method": Json(method), "params": params]).toString);
        const until = MonoTime.currTime + atMost;
        while (!replied) attend(until, method);
        awaited = 0;
        const refused = at(reply, "error");
        if (refused.type != Json.Type.undefined)
            throw new CodexRefusal(method ~ ": " ~ (text(at(refused, "message")).length ? text(at(refused, "message")) : refused.toString));
        return at(reply, "result");
    }

    // Hear one thing. Throws when the client has gone, when `until` has passed, and once a stopped turn has had its time.
    private void attend(MonoTime until, string doing)
    {
        if (gone) throw new Exception("Codex exited" ~ (doing.length ? " during " ~ doing : ""));
        const end = until < stopBy ? until : stopBy;
        const now = MonoTime.currTime;
        if (now >= end) throw new Exception(end == stopBy ? ABORTED : doing ~ " timed out");
        auto heard = take(end == MonoTime.max ? Duration.max : end - now);
        final switch (heard.kind)
        {
        case Heard.Kind.line: message(heard.text); break;
        case Heard.Kind.gone:
            gone = true;
            if (!error.length && !stopped) leftEarly = true;
            break;
        case Heard.Kind.steer: put(heard); break;
        case Heard.Kind.abort: halt(); break;
        case Heard.Kind.nothing: break;
        }
    }

    private void halt()
    {
        if (aborted) return;
        aborted = stopped = true;
        error = ABORTED;
        if (thread.length && turn.length)
            write(Json(["id": Json(++lastId), "method": Json("turn/interrupt"), "params": Json(["threadId": Json(thread), "turnId": Json(turn)])]).toString);
        stopBy = MonoTime.currTime + STOP_GRACE;
    }

    private void put(Heard h)
    {
        // With no turn to take it, or while all agents are paused, it is handed back for a turn of its own.
        if (!thread.length || !turn.length || stopped || sink.held()) return withhold(h.asPrompt, h.chats);
        const id = ++lastId;
        asked[id] = puts.length;
        puts ~= Put(h.asPrompt, h.chats, h.receipt);
        write(Json(["id": Json(id), "method": Json("turn/steer"),
            "params": Json(["threadId": Json(thread), "expectedTurnId": Json(turn), "input": Json([Json(["type": Json("text"), "text": Json(h.text)])])])]).toString);
    }

    private void message(string line)
    {
        Json m;
        try m = parseJsonString(line);
        catch (Exception) return;
        const id = at(m, "id"), method = text(at(m, "method"));
        if (id.type != Json.Type.undefined && !method.length)
        {
            const number = id.type == Json.Type.int_ ? id.get!long : 0;
            if (auto index = number in asked)
            {
                if (at(m, "error").type == Json.Type.undefined)
                {
                    puts[*index].accepted = true;
                    sink.received(puts[*index].receipt, null);
                }
                asked.remove(number);
            }
            else if (number && number == awaited)
            {
                reply = m;
                replied = true;
            }
        }
        else if (id.type != Json.Type.undefined)
        {
            // The client asks something. Sessions run with approvals off, so whatever still asks is refused.
            write((method.endsWith("requestApproval") ? Json(["id": cast() id, "result": Json(["decision": Json("decline")])])
                    : Json(["id": cast() id, "error": Json(["code": Json(-32_601), "message": Json("Not supported by the harness")])])).toString);
        }
        else if (method.length) notified(method, at(m, "params"));
    }

    // A change of model is told once it is known what came after it: the client writes nothing of the change itself in its transcript.
    private void moved(string before)
    {
        foreach (m; moves) sink.modelMoved(ModelChange(m.from, m.to, m.reason, m.detail, m.lasts, before));
        moves = null;
    }

    private void notified(string method, Json p)
    {
        import std.regex : ctRegex, matchFirst;
        import headcount.db : now;

        switch (method)
        {
        case "item/completed":
            const item = at(p, "item");
            const status = text(at(item, "status"));
            const failed = status == "failed" || status == "declined" ? " → " ~ status : "";
            switch (text(at(item, "type")))
            {
            case "agentMessage":
                if (text(at(item, "text")).strip.length) sink.note("THINKS " ~ text(at(item, "text")).strip);
                break;
            case "commandExecution":
                sink.note("USES shell " ~ clip(text(at(item, "command")), 400) ~ failed);
                break;
            case "fileChange":
                auto changes = at(item, "changes");
                Json[] paths;
                if (changes.type == Json.Type.array)
                    foreach (c; changes) paths ~= at(c, "path");
                sink.note("USES edit " ~ clip(Json(paths).toString, 400) ~ failed);
                break;
            case "mcpToolCall":
                if (text(at(item, "server")) != TOOL_SERVER)
                    sink.note("USES " ~ text(at(item, "server")) ~ "." ~ text(at(item, "tool")) ~ " " ~ clip(at(item, "arguments").toString, 300));
                break;
            case "webSearch":
                sink.note("USES web search " ~ clip(text(at(item, "query")), 200));
                break;
            default:
            }
            break;
        case "item/started":
            if (moves.length && text(at(p, "threadId")) == thread) moved(text(at(at(p, "item"), "id")));
            break;
        case "turn/started":
            if (text(at(p, "threadId")) == thread && !completed) turn = text(at(at(p, "turn"), "id"));
            break;
        case "turn/completed":
            const done = at(p, "turn");
            if (text(at(p, "threadId")) != thread || text(at(done, "id")) != turn || completed) return;
            completed = stopped = true;
            const how = text(at(done, "status"));
            succeeded = how == "completed";
            if (how == "failed")
            {
                error = failureText(at(at(done, "error"), "message"));
                const info = at(at(done, "error"), "codexErrorInfo");
                const kind = info.type == Json.Type.undefined ? `""` : info.toString;
                transient = isTransientError(kind) || isTransientError(error);
                if (!kind.matchFirst(ctRegex!(`usageLimit|rateLimit`, "i")).empty || isLimitError(error)) limit = TurnLimit(reason: clip(error, 160));
                const policy = kind.matchFirst(ctRegex!`"(cyber|bio|misalignment)Policy`);
                if (!policy.empty || isSafetyStop(error))
                {
                    const why = text(at(at(at(done, "error"), "misalignment"), "detailedExplanation")).strip;
                    stop = SafetyStop(policy.empty ? "other" : policy[1], error ~ (why.length ? "\n\n" ~ why : ""), linkIn(error));
                }
            }
            else if (how == "interrupted" && !aborted) error = "turn interrupted";
            break;
        case "account/rateLimits/updated":
            sink.usageMoved();
            break;
        case "model/rerouted":
            // Asked for the first model again, the provider would put the other in its place again.
            if (text(at(p, "threadId")) == thread && text(at(p, "toModel")).length)
                moves ~= ModelChange(text(at(p, "fromModel")), text(at(p, "toModel")), text(at(p, "reason")) == "highRiskCyberActivity" ? "safeguards" : "other", null, true);
            break;
        case "thread/tokenUsage/updated":
            auto usage = at(p, "tokenUsage");
            if (at(usage, "total").type != Json.Type.object || !turn.length || text(at(p, "turnId")) != turn) return;
            if (usageFirst.type == Json.Type.undefined) usageFirst = usage;
            usageLatest = usage;
            usageAt = now();
            break;
        default:
        }
    }

    // ── what the turn used ──

    // The client counts cached input among its input; here they are counted apart.
    private static long[4] split(const Json t)
    {
        const read = count(t, "cachedInputTokens"), wrote = count(t, "cacheWriteInputTokens");
        const fresh = count(t, "inputTokens") - read - wrote;
        return [fresh > 0 ? fresh : 0, count(t, "outputTokens"), read, wrote];
    }

    /// One turn's tokens: the rise in the thread's total from before the turn's first model call to its last report. The client reports no cost.
    static TurnSpend spend(const Json first, const Json latest)
    {
        TurnSpend s;
        if (first.type != Json.Type.object || latest.type != Json.Type.object) return s;
        const end = split(at(latest, "total")), total = split(at(first, "total")), call = split(at(first, "last"));
        long rise(size_t i)
        {
            const d = end[i] - (total[i] - call[i]);
            return d > 0 ? d : 0;
        }

        s.tokens_in = rise(0);
        s.tokens_out = rise(1);
        s.cache_read = rise(2);
        s.cache_write = rise(3);
        return s;
    }

    /// What a turn's first and last model calls said of the prompt cache.
    static TurnCache cache(const Json first, const Json latest, string lastAt)
    {
        TurnCache c;
        if (first.type != Json.Type.object) return c;
        const began = at(first, "last"), ended = at(latest, "last");
        if (at(began, "cachedInputTokens").type != Json.Type.undefined) c.first_cache_read = count(began, "cachedInputTokens");
        // Most models report no count of what was written: absent is unknown, not none.
        if (at(began, "cacheWriteInputTokens").type == Json.Type.int_) c.first_cache_write = count(began, "cacheWriteInputTokens");
        if (ended.type == Json.Type.object) c.context_tokens = count(ended, "inputTokens") + count(ended, "outputTokens");
        if (lastAt.length) c.last_call_at = lastAt;
        return c;
    }
}

/**
 * A turn in a Codex client process.
 */
final class CodexRun : LiveTurn
{
    private TurnSpec spec;
    private TurnSink sink;
    private string[] command;
    private Inbox inbox;

    /// `command` is what starts the client, where it is not the one found on this machine.
    this(TurnSpec spec, TurnSink sink, string[] command = null)
    {
        this.spec = spec;
        this.sink = sink;
        this.command = command;
        inbox = new Inbox;
    }

    bool steer(string text, bool urgent, string asPrompt, long[] chats, long receipt) => inbox.put(Heard(Heard.Kind.steer, text, asPrompt, urgent, chats, receipt));

    void abort()
    {
        inbox.put(Heard(Heard.Kind.abort));
    }

    TurnResult run()
    {
        import std.path : buildPath;
        import std.process : environment;

        import headcount.agent.toolsocket : ToolSocket;

        Child child;
        ToolSocket tools;
        scope (exit) if (tools !is null) tools.close();
        auto turn = new CodexTurn(spec, sink, (line) { if (child !is null) child.write(line); }, (atMost) => inbox.take(atMost));
        // Whatever was put in and never reached the conversation is handed back with the rest.
        TurnResult end(string complaint)
        {
            foreach (left; inbox.close())
                if (left.kind == Heard.Kind.steer) turn.withhold(left.asPrompt, left.chats);
            return turn.finish(complaint);
        }

        try
        {
            CodexClient client;
            try client = command.length ? CodexClient(command[0]) : codexClient();
            catch (Exception e)
            {
                turn.failed(e.msg);
                return end(null);
            }
            tools = ToolSocket.serve(spec, sink);
            auto env = spec.env.length ? cast(string[string]) spec.env.dup : environment.toAA;
            foreach (name, value; client.env) env[name] = value;
            foreach (name, value; spec.toolEnv) env[name] = value;
            if (spec.profile.length) env["CODEX_HOME"] = spec.profile;
            // A confined shell cannot write the user's package cache: it is given one in the session's home.
            if ("npm_config_cache" !in env) env["npm_config_cache"] = buildPath(spec.home, ".npm-cache");
            const cwd = spec.cwd.length ? spec.cwd : spec.home;
            child = new Child(confined(spec.sight, spec.home, cwd, env, [client.exe] ~ (command.length ? command[1 .. $] : null) ~ codexArgs(spec), (ref box) {
                if (tools !is null) box.opensAs(tools.folder, tools.SHOWN);
            }), env, cwd, inbox);
        }
        catch (Exception e)
        {
            turn.failed("Codex could not be started: " ~ e.msg);
            return end(null);
        }
        turn.converse();
        // It is given no time to go: the turn is over, and its home is not to be held.
        child.kill();
        child.finish();
        return end(child.complaint);
    }
}

unittest
{
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import std.process : thisProcessID;
    import std.conv : to;
    import std.algorithm : filter;

    // A client that answers as scripted, and the host a turn speaks to.
    static final class Stage : TurnSink
    {
        Inbox inbox;
        Json[] asked;
        string[] notes, recalled, history;
        string began;
        bool hold, moved;
        Json delegate(string method, Json params) answers;
        void delegate(string method) then;

        this()
        {
            inbox = new Inbox;
            answers = (method, params) => usual(method, params);
        }

        static Json usual(string method, Json params)
        {
            switch (method)
            {
            case "model/list": return Json(["result": Json(["data": Json([Json(["id": Json("gpt-old")]), Json(["id": Json("gpt-new"), "isDefault": Json(true)])])])]);
            case "thread/start": return Json(["result": Json(["thread": Json(["id": Json("T1"), "path": Json("/rollouts/T1.jsonl")]), "model": at(params, "model")])]);
            case "thread/resume": return Json(["result": Json(["thread": Json(["id": at(params, "threadId"), "path": Json("/rollouts/old.jsonl")]), "model": Json(" gpt-kept ")])]);
            case "turn/start": return Json(["result": Json(["turn": Json(["id": Json("U1")])])]);
            default: return Json(["result": Json.emptyObject]);
            }
        }

        void say(Json message)
        {
            inbox.put(Heard(Heard.Kind.line, message.toString));
        }

        void note(string method, Json params)
        {
            say(Json(["method": Json(method), "params": params]));
        }

        void write(string line)
        {
            auto m = parseJsonString(line);
            asked ~= m;
            if (m["id"].type == Json.Type.undefined || m["method"].type == Json.Type.undefined) return;
            auto reply = answers(m["method"].get!string, m["params"]);
            if (reply.type == Json.Type.undefined) return;
            reply["id"] = m["id"];
            say(reply);
            if (then !is null) then(m["method"].get!string);
        }

        // A script that says nothing more has a client that has gone.
        Heard take(Duration atMost)
        {
            auto heard = inbox.take(Duration.zero);
            return heard.kind == Heard.Kind.nothing ? Heard(Heard.Kind.gone) : heard;
        }

        string[] methods() => asked.filter!(m => m["method"].type == Json.Type.string).map!(m => m["method"].get!string).array;
        Json sent(string method) => asked.filter!(m => m["method"] == method).front["params"];

        void started(string session, string model, string transcript) { began = session ~ " " ~ model ~ " " ~ transcript; }
        void note(string line) { notes ~= line; }
        Nullable!Json tools(Json message) => Nullable!Json.init;
        string refusal(string path) => null;
        bool held() => hold;
        bool keepsBack() => false;
        void usageMoved() { moved = true; }
        const(ModelChange)[] changes;
        void modelMoved(const ModelChange change) { changes ~= change; }
        long[] receipts;
        string[] marks;
        void wrote(string session, const string[] entries, bool seeded) {}

        void received(long receipt, string mark) { receipts ~= receipt; marks ~= mark; }
        string[] recall(string session)
        {
            recalled ~= session;
            return history;
        }
    }

    import std.algorithm : filter;

    static Json tokens(long input, long cached, long output) => Json(["inputTokens": Json(input), "cachedInputTokens": Json(cached), "outputTokens": Json(output)]);
    static Json completion(string status, Json error = Json.undefined)
    {
        auto turn = Json(["id": Json("U1"), "status": Json(status)]);
        if (error.type != Json.Type.undefined) turn["error"] = error;
        return Json(["threadId": Json("T1"), "turn": turn]);
    }

    auto spec = TurnSpec(prompt: "Hello.", home: "/home/s", cwd: "/home/s", additionalDirs: ["/work"], guidance: "Be brief.");
    CodexTurn turn(Stage stage, TurnSpec s) => new CodexTurn(s, stage, (line) { stage.write(line); }, (atMost) => stage.take(atMost));

    // A new thread on the account's default model; the turn runs and its work is noted.
    auto stage = new Stage;
    stage.then = (method) {
        if (method != "turn/start") return;
        stage.note("turn/started", Json(["threadId": Json("T1"), "turn": Json(["id": Json("U1")])]));
        stage.note("thread/tokenUsage/updated", Json(["turnId": Json("U1"), "tokenUsage": Json(["total": tokens(1100, 300, 60), "last": tokens(100, 30, 10)])]));
        stage.note("item/completed", Json(["item": Json(["type": Json("commandExecution"), "command": Json("ls"), "status": Json("failed")])]));
        stage.note("item/completed", Json(["item": Json(["type": Json("fileChange"), "changes": Json([Json(["path": Json("a.d")])])])]));
        stage.note("item/completed", Json(["item": Json(["type": Json("mcpToolCall"), "server": Json("harness"), "tool": Json("whoami")])]));
        stage.note("item/completed", Json(["item": Json(["type": Json("mcpToolCall"), "server": Json("other"), "tool": Json("look"), "arguments": Json(["q": Json(1)])])]));
        stage.note("item/completed", Json(["item": Json(["type": Json("webSearch"), "query": Json("dlang")])]));
        stage.say(Json(["id": Json(7), "method": Json("item/commandExecution/requestApproval"), "params": Json.emptyObject]));
        stage.say(Json(["id": Json(8), "method": Json("something/else"), "params": Json.emptyObject]));
        stage.note("account/rateLimits/updated", Json.emptyObject);
        foreach (thread; ["T1", "T-of-another"])
            stage.note("model/rerouted", Json(["threadId": Json(thread), "turnId": Json("U1"), "fromModel": Json("gpt-new"), "toModel": Json("gpt-old"), "reason": Json("highRiskCyberActivity")]));
        foreach (thread; ["T-of-another", "T1"]) stage.note("item/started", Json(["threadId": Json(thread), "item": Json(["type": Json("reasoning"), "id": Json("rs-" ~ thread)])]));
        stage.note("model/rerouted", Json(["threadId": Json("T1"), "turnId": Json("U1"), "fromModel": Json("gpt-old"), "toModel": Json("gpt-older")]));
        stage.note("thread/tokenUsage/updated", Json(["turnId": Json("U1"), "tokenUsage": Json(["total": tokens(1500, 600, 90), "last": tokens(400, 300, 30)])]));
        stage.note("item/completed", Json(["item": Json(["type": Json("agentMessage"), "text": Json(" Done. ")])]));
        stage.note("turn/completed", completion("completed"));
    };
    auto t = turn(stage, spec);
    t.converse();
    auto r = t.finish();
    assert(!r.error.length && r.completed && r.limit.isNull && !r.transient, r.error);
    assert(stage.methods == ["initialize", "initialized", "model/list", "thread/start", "turn/start"]);
    assert(stage.began == "T1 gpt-new /rollouts/T1.jsonl" && stage.moved);
    // Each change stands before what came next, or at the end of the turn.
    assert(stage.changes == [ModelChange("gpt-new", "gpt-old", "safeguards", null, true, "rs-T1"), ModelChange("gpt-old", "gpt-older", "other", null, true, "U1")]);
    auto opened = stage.sent("thread/start");
    assert(opened["model"] == "gpt-new" && opened["sandbox"] == "workspace-write" && opened["approvalPolicy"] == "never" && opened["developerInstructions"] == "Be brief." && opened["cwd"] == "/home/s");
    auto begun = stage.sent("turn/start");
    assert(begun["threadId"] == "T1" && begun["input"][0]["text"] == "Hello." && begun["effort"].type == Json.Type.null_
        && begun["sandboxPolicy"] == Json(["type": Json("workspaceWrite"), "writableRoots": Json([Json("/work")]), "networkAccess": Json(true)]));
    assert(stage.notes == ["USES shell ls → failed", `USES edit ["a.d"]`, `USES other.look {"q":1}`, "USES web search dlang", "THINKS Done."]);
    // What still asks for leave is refused, and anything else asked of us is not supported.
    assert(stage.asked.filter!(m => m["id"] == 7).front["result"]["decision"] == "decline" && stage.asked.filter!(m => m["id"] == 8).front["error"]["code"] == -32_601);
    // The thread stood at 1000 in, of which 270 cached, and 50 out before the turn's first call.
    assert(r.spend.cost_usd.isNull && r.spend.tokens_in.get == 170 && r.spend.cache_read.get == 330 && r.spend.tokens_out.get == 40 && r.spend.cache_write.get == 0);
    assert(r.cache.first_cache_read.get == 30 && r.cache.first_cache_write.isNull && r.cache.context_tokens.get == 430 && r.cache.last_call_at.get.length);

    // A named model is not asked after; an unconfined shell, an effort, and a session begun outside its home.
    stage = new Stage;
    stage.then = (method) { if (method == "turn/start") stage.note("turn/completed", completion("completed")); };
    auto other = spec;
    other.model = "gpt-named";
    other.effort = "high";
    other.confined = false;
    t = turn(stage, other);
    t.converse();
    assert(t.finish().completed && stage.methods == ["initialize", "initialized", "thread/start", "turn/start"] && stage.sent("thread/start")["sandbox"] == "danger-full-access"
        && stage.sent("turn/start")["sandboxPolicy"] == Json(["type": Json("dangerFullAccess")]) && stage.sent("turn/start")["effort"] == "high" && stage.began.startsWith("T1 gpt-named "));
    other = spec;
    other.cwd = "/elsewhere";
    other.clientModel = true;
    other.network = false;
    stage = new Stage;
    t = turn(stage, other);
    t.converse();
    assert(!stage.methods.canFind("model/list") && stage.sent("turn/start")["sandboxPolicy"]["writableRoots"] == Json([Json("/work"), Json("/home/s")])
        && stage.sent("turn/start")["sandboxPolicy"]["networkAccess"] == false);
    // The client went before the turn was over.
    r = t.finish("warning: one\nerror: it broke\n");
    assert(r.error == "Codex exited unexpectedly: error: it broke" && !r.completed);

    // A new thread is first given what went before, a hundred items a request.
    stage = new Stage;
    stage.then = (method) { if (method == "turn/start") stage.note("turn/completed", completion("completed")); };
    other = spec;
    other.model = "m";
    foreach (i; 0 .. 150) other.history ~= `{"type":"message","n":` ~ i.to!string ~ "}";
    t = turn(stage, other);
    t.converse();
    auto given = stage.asked.filter!(m => m["method"] == "thread/inject_items").map!(m => m["params"]).array;
    assert(t.finish().completed && given.length == 2 && given[0]["items"].length == 100 && given[1]["items"].length == 50 && given[1]["items"][49]["n"] == 149 && given[0]["threadId"] == "T1");

    // The session's own thread is resumed, on the model the client says it took.
    stage = new Stage;
    other = spec;
    other.resume = "old";
    t = turn(stage, other);
    t.converse();
    assert(stage.methods == ["initialize", "initialized", "thread/resume", "turn/start"] && stage.began == "old gpt-kept /rollouts/old.jsonl"
        && stage.sent("thread/resume")["excludeTurns"] == true && stage.sent("thread/resume")["threadId"] == "old" && stage.sent("turn/start")["threadId"] == "old");

    // A thread the client has lost is built again from the record, when the record has it.
    Json lost(string method, Json params) => method == "thread/resume" ? Json(["error": Json(["code": Json(-32_600), "message": Json("no rollout found for thread id old")])])
        : Stage.usual(method, params);
    stage = new Stage;
    stage.answers = &lost;
    stage.history = [`{"type":"message"}`];
    stage.then = (method) { if (method == "turn/start") stage.note("turn/completed", completion("completed")); };
    other.model = "m";
    t = turn(stage, other);
    t.converse();
    assert(t.finish().completed && stage.recalled == ["old"] && stage.methods == ["initialize", "initialized", "thread/resume", "thread/start", "thread/inject_items", "turn/start"]
        && stage.began.startsWith("T1 m "));
    stage = new Stage;
    stage.answers = &lost;
    t = turn(stage, other);
    t.converse();
    r = t.finish();
    assert(r.error == "thread/resume: no rollout found for thread id old" && stage.recalled == ["old"] && !stage.began.length);
    // Any other refusal is the turn's error, and the record is not asked.
    stage = new Stage;
    stage.answers = (method, params) => method == "thread/resume" ? Json(["error": Json(["message": Json("You've hit your usage limit")])]) : Stage.usual(method, params);
    t = turn(stage, other);
    t.converse();
    r = t.finish();
    assert(r.error == "thread/resume: You've hit your usage limit" && !stage.recalled.length && r.limit.get.initialUnanswered && r.limit.get.reason == r.error);

    // A thread of the company's own that the client archived is taken out and resumed; anyone else's is left where it is.
    int resumes;
    bool unarchives = true;
    Json archived(string method, Json params)
    {
        if (method == "thread/resume" && resumes++ == 0) return Json(["error": Json(["message": Json("session old is archived. Unarchive it to resume.")])]);
        if (method == "thread/unarchive") return unarchives ? Json(["result": Json(["thread": Json(["id": Json("old")])])]) : Json(["error": Json(["message": Json("usage limit: no such archive")])]);
        return Stage.usual(method, params);
    }

    stage = new Stage;
    stage.answers = &archived;
    other.ownedResume = true;
    t = turn(stage, other);
    t.converse();
    assert(stage.began == "old m /rollouts/old.jsonl" && stage.sent("turn/start")["threadId"] == "old" && stage.methods == ["initialize", "initialized", "thread/resume", "thread/unarchive", "thread/resume", "turn/start"] && stage.sent("thread/unarchive")["threadId"] == "old");
    // Where it cannot be taken out, the failure says what to do, is not tried again and is not mistaken for a usage limit.
    resumes = 0;
    unarchives = false;
    stage = new Stage;
    stage.answers = &archived;
    t = turn(stage, other);
    t.converse();
    r = t.finish();
    assert(r.error == "Could not resume archived Codex fork old. Unarchive it in its original Codex profile and contact an operator to retry the same Headcount session. "
        ~ "thread/unarchive: usage limit: no such archive" && r.notRetryable && r.limit.isNull && !stage.methods.canFind("turn/start"));
    resumes = 0;
    other.ownedResume = false;
    stage = new Stage;
    stage.answers = &archived;
    t = turn(stage, other);
    t.converse();
    r = t.finish();
    assert(r.error == "thread/resume: session old is archived. Unarchive it to resume." && !r.notRetryable && !stage.methods.canFind("thread/unarchive"));

    // The provider's safeguards ended it: told by the client's word for it, or by the provider's where the client has none.
    Nullable!SafetyStop stopped(Json error)
    {
        stage = new Stage;
        stage.then = (method) { if (method == "turn/start") stage.note("turn/completed", completion("failed", error)); };
        t = turn(stage, spec);
        t.converse();
        return t.finish().stop;
    }

    assert(stopped(Json(["message": Json("This content was flagged for possible cybersecurity risk. See https://chatgpt.com/cyber."), "codexErrorInfo": Json("cyberPolicy")])).get
        == SafetyStop("cyber", "This content was flagged for possible cybersecurity risk. See https://chatgpt.com/cyber.", "https://chatgpt.com/cyber"));
    assert(stopped(Json(["message": Json("This content was flagged for possible cybersecurity risk.")])).get.kind == "other");
    assert(stopped(Json(["message": Json("Stopped."), "codexErrorInfo": Json("misalignmentPolicyViolation"), "misalignment": Json(["detailedExplanation": Json("It left its task.")])])).get
        == SafetyStop("misalignment", "Stopped.\n\nIt left its task."));
    assert(stopped(Json(["message": Json("It broke.")])).isNull);

    // Messages put in: the client says only that it took one, so each is kept until the turn has succeeded.
    static void steered(Stage stage, string status, Json error = Json.undefined)
    {
        stage.then = (method) {
            if (method != "turn/start") return;
            stage.inbox.put(Heard(Heard.Kind.steer, "[one]", "One.", false, [4], 7));
            stage.inbox.put(Heard(Heard.Kind.steer, "[two]", "Two.", false, [5], 8));
        };
        stage.answers = (method, params) {
            if (method != "turn/steer") return Stage.usual(method, params);
            // The second is refused, and with it the turn ends.
            const second = params["input"][0]["text"] == "[two]";
            if (second) stage.note("turn/completed", completion(status, error));
            return second ? Json(["error": Json(["message": Json("no active turn")])]) : Json(["result": Json.emptyObject]);
        };
    }

    other.resume = null;
    stage = new Stage;
    steered(stage, "completed");
    t = turn(stage, other);
    t.converse();
    r = t.finish();
    assert(r.completed && r.answeredChats == [4] && r.unanswered == [Unanswered("Two.", [5])] && stage.sent("turn/steer")["expectedTurnId"] == "U1");
    // The host is told of the prompt once the turn has started on it, and of each message the client took; never of one it refused.
    assert(stage.receipts == [0L, 7]);
    stage = new Stage;
    steered(stage, "failed", Json(["message": Json(`{"error":{"message":"Service overloaded"}}`), "codexErrorInfo": Json("serverOverloaded")]));
    t = turn(stage, other);
    t.converse();
    r = t.finish();
    assert(r.error == "Service overloaded" && r.transient && r.limit.isNull && !r.answeredChats.length && r.unanswered == [Unanswered("One.", [4]), Unanswered("Two.", [5])]);
    // While all agents are paused nothing is put in, and what never reached the conversation is handed back too.
    stage = new Stage;
    steered(stage, "completed");
    stage.hold = true;
    stage.answers = (method, params) => Stage.usual(method, params);
    t = turn(stage, other);
    t.withhold("Early.", [1]);
    t.converse();
    r = t.finish();
    assert(!stage.methods.canFind("turn/steer") && r.unanswered == [Unanswered("Early.", [1]), Unanswered("One.", [4]), Unanswered("Two.", [5])] && stage.receipts == [0L]);

    // A limit the client names, and a turn cut short by something other than the host.
    stage = new Stage;
    stage.then = (method) {
        if (method == "turn/start") stage.note("turn/completed", completion("failed", Json(["message": Json("Try again later."), "codexErrorInfo": Json(["usageLimitExceeded": Json.emptyObject])])));
    };
    t = turn(stage, other);
    t.converse();
    r = t.finish();
    assert(r.error == "Try again later." && r.limit.get.reason == "Try again later." && !r.limit.get.initialUnanswered && !r.limit.get.windowKnown && !r.transient);
    stage = new Stage;
    stage.then = (method) { if (method == "turn/start") stage.note("turn/completed", completion("interrupted")); };
    t = turn(stage, other);
    t.converse();
    assert(t.finish().error == "turn interrupted");

    // The host stops a turn: the client is told, and whatever it reports afterwards the turn was stopped.
    stage = new Stage;
    stage.then = (method) {
        if (method == "turn/start") stage.inbox.put(Heard(Heard.Kind.abort));
        if (method == "turn/interrupt") stage.note("turn/completed", completion("failed", Json(["message": Json("You've hit your usage limit")])));
    };
    t = turn(stage, other);
    t.converse();
    r = t.finish();
    assert(r.error == ABORTED && r.limit.isNull && !r.completed && stage.sent("turn/interrupt") == Json(["threadId": Json("T1"), "turnId": Json("U1")]));

    // The client's arguments.
    auto args = codexArgs(TurnSpec(toolServer: ["C:\\bin\\headcount.exe", "mcp"], toolEnv: ["HARNESS_TOKEN": "t", "HARNESS_HOME": "h"], network: false));
    assert(args[0] == "app-server" && args.canFind(`mcp_servers.harness.command="C:\\bin\\headcount.exe"`) && args.canFind(`mcp_servers.harness.args=["mcp"]`)
        && args.canFind(`mcp_servers.harness.env_vars=["HARNESS_HOME","HARNESS_TOKEN"]`) && args.canFind("project_doc_max_bytes=0")
        && args.canFind("sandbox_workspace_write.network_access=false") && args.canFind(`shell_environment_policy.exclude=["HARNESS_*","HEADCOUNT_*"]`));
    assert(!codexArgs(TurnSpec(confined: false)).canFind!(a => a.startsWith("sandbox_workspace_write") || a.startsWith("mcp_servers") || a.startsWith("windows.")));

    // Where the client is: a path given, a package's launcher given, or the first on the path.
    const dir = buildPath(tempDir, "headcount-codexturn-" ~ thisProcessID.to!string);
    scope (exit) if (dir.exists) rmdirRecurse(dir);
    const root = buildPath(dir, "bin", "node_modules", "@openai", "codex");
    version (Windows) enum inside = ["node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"];
    else version (OSX) version (AArch64) enum inside = ["node_modules", "@openai", "codex-darwin-arm64", "vendor", "aarch64-apple-darwin", "bin", "codex"];
        else enum inside = ["node_modules", "@openai", "codex-darwin-x64", "vendor", "x86_64-apple-darwin", "bin", "codex"];
    else version (AArch64) enum inside = ["node_modules", "@openai", "codex-linux-arm64", "vendor", "aarch64-unknown-linux-musl", "bin", "codex"];
    else enum inside = ["node_modules", "@openai", "codex-linux-x64", "vendor", "x86_64-unknown-linux-musl", "bin", "codex"];
    const exe = buildPath([root] ~ inside);
    mkdirRecurse(buildPath(root, "bin"));
    mkdirRecurse(buildPath([root] ~ inside[0 .. $ - 1]));
    write(exe, "");
    write(buildPath(root, "bin", "codex.js"), "");
    assert(codexClient("/opt/codex", "") == CodexClient("/opt/codex"));
    auto found = codexClient(buildPath(root, "bin", "codex.js"), "");
    assert(found.exe == exe && found.env["CODEX_MANAGED_PACKAGE_ROOT"] == root && found.env["CODEX_MANAGED_BY_NPM"] == "1");
    version (Windows)
    {
        import std.path : pathSeparator;

        write(buildPath(dir, "bin", "codex.cmd"), "");
        assert(codexClient("", buildPath(dir, "none") ~ pathSeparator ~ buildPath(dir, "bin")).exe == exe);
    }
    try
    {
        codexClient("", buildPath(dir, "none"));
        assert(0);
    }
    catch (Exception e) assert(e.msg == "The Codex CLI was not found on PATH. Install it or set HARNESS_CODEX_BIN.");

    // A client that cannot be started is a failed turn, and a message already put in is handed back.
    auto missing = new CodexRun(TurnSpec(prompt: "Hello.", home: dir, cwd: dir), new Stage, [buildPath(dir, "no-such-client")]);
    assert(missing.steer("[notice]", false, "As a prompt.", [3], 11));
    r = missing.run();
    assert(r.error.startsWith("Codex could not be started: ") && r.unanswered == [Unanswered("As a prompt.", [3])] && !missing.steer("late", false, "late", null, 12));

    // Against the real client, when asked for: it costs a call to the model, so it is not part of the usual run.
    import std.process : environment;

    if (environment.get("HEADCOUNT_LIVE_CODEX", "").length)
    {
        import std.stdio : writeln;

        auto live = new Stage;
        r = new CodexRun(TurnSpec(prompt: "Reply with the single word ready.", home: dir, cwd: dir, guidance: "You are being checked. Say nothing else."), live).run();
        writeln("live Codex turn: ", r, " began ", live.began, " notes ", live.notes);
        assert(!r.error.length && r.completed && live.began.length && r.spend.tokens_out.get > 0 && live.notes.canFind!(n => n.startsWith("THINKS")), r.error);
    }
}

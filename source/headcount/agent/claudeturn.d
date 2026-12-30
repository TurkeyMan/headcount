/**
 * A turn in Claude Code.
 *
 * Claude Code is run as a child and spoken to in lines of JSON on its standard streams. The first line sets
 * it up: the standing guidance, and the name of a tool server that it will reach through this same
 * channel, so that the agent's tool calls come to the host with no process or credential between. Then
 * the prompt goes in as a user message. Input stays open for the whole turn so that messages can be handed
 * to the agent while it works. Claude Code echoes each message when it takes it in, and each result names
 * the messages it consumed; the turn is over when a result arrives with nothing left unread. A message no
 * result ever took is handed back, to be given again and not lost.
 *
 * `ClaudeTurn` is the conversation alone. It is fed the client's lines and writes its own through a
 * delegate, so it can be exercised line by line with no process. `runClaude` puts a process around it.
 *
 * The protocol is Claude Code's own and is not published as a contract. It was read from Claude Code
 * 2.1.316; a later client that changes it will show here first.
 */
module headcount.agent.claudeturn;

import core.time : seconds;
import std.algorithm : any, canFind, filter, map, startsWith;
import std.array : array, join;
import std.string : strip;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.agent.client : Child, Heard, Inbox;
import headcount.agent.sandbox : confined;
import headcount.agent.session : Totals, TurnCache;
import headcount.agent.turn;

/// Tools that write a file at a path they are given.
immutable FILE_WRITE_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit"];
/// Tools that start something which outlives the turn.
immutable BACKGROUND_TOOLS = ["Monitor", "ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "RemoteTrigger"];
/// Tools that reach the web.
immutable WEB_TOOLS = ["WebFetch", "WebSearch"];
/// The name the client knows the tool server by.
enum TOOL_SERVER = "harness";

private enum NO_BACKGROUND = "Background and scheduled tools can outlive your turn and lose access to harness tools. Use foreground Bash with a long enough timeout, "
    ~ "or use Agent with run_in_background: false and without remote isolation.";

private immutable string[string] LIMIT_NAMES;
shared static this()
{
    LIMIT_NAMES = ["five_hour": "5-hour", "seven_day": "weekly", "seven_day_opus": "weekly Opus", "seven_day_sonnet": "weekly Sonnet",
        "seven_day_overage_included": "weekly", "overage": "extra usage"];
}

/// The arguments Claude Code is started with for a turn.
string[] claudeArgs(const TurnSpec spec)
{
    string[] args = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"];
    if (spec.effort.length) args ~= ["--effort", spec.effort];
    if (spec.model.length) args ~= ["--model", spec.model];
    // Leave to use a tool is asked of us on this channel.
    args ~= "--permission-prompt-tool=stdio";
    if (spec.resume.length) args ~= ["--resume", spec.resume];
    // With the network off its web tools go. That does not stop a shell command from reaching the network.
    args ~= ["--disallowedTools", (BACKGROUND_TOOLS ~ (spec.network ? null : WEB_TOOLS)).join(",")];
    args ~= ["--mcp-config", Json(["mcpServers": Json([TOOL_SERVER: Json(["type": Json("sdk"), "name": Json(TOOL_SERVER)])])]).toString];
    // Alone: no settings of the user's or the project's, no memory files and no other tool servers come in.
    args ~= ["--setting-sources", "", "--strict-mcp-config", "--permission-mode", "default"];
    foreach (dir; spec.additionalDirs) args ~= ["--add-dir", dir];
    if (spec.cwd.length && spec.cwd != spec.home) args ~= ["--add-dir", spec.home];
    args ~= "--replay-user-messages";
    return args;
}

// A member of an object, and nothing of anything else: the client's lines are not ours to trust the shape of.
private Json at(const Json j, string key) => j.type == Json.Type.object ? cast() j[key] : Json.undefined;

final class ClaudeTurn
{
    private TurnSpec spec;
    private TurnSink sink;
    private void delegate(string line) write;

    private static struct Sent
    {
        bool urgent;
        string asPrompt;
        long[] chats;
        long receipt;
        bool taken; // the host has been told the client took it in
    }

    private Sent[string] sent;
    private string[] order; // the messages sent, in the order they went
    private bool[string] replayed, answered, withheld;
    private string initial;
    private long unread;
    private bool settled; // a result arrived while messages were still unread
    private bool completed, aborted;
    private string error;
    private string flagged; // what a request was refused for, once no model is left to give it to
    private Nullable!SafetyStop stop;
    private Json rejected; // a limit the client said it refused this turn for
    private Nullable!Totals totals;
    private long controlId;

    // The turn's main-thread model calls: the first and last, and what its results wrote to cache.
    private Json firstUse, lastUse;
    private string lastAt;
    private Nullable!long wrote5m, wrote1h;

    /// Set once nothing more is to be said to the client: its input is to be closed.
    bool closed;
    /// Set once the host has asked the client to stop the turn, until the client has.
    bool stopping;

    this(TurnSpec spec, TurnSink sink, void delegate(string line) write)
    {
        this.spec = spec;
        this.sink = sink;
        this.write = write;
    }

    private void send(Json message)
    {
        write(message.toString);
    }

    private static string newId()
    {
        import std.uuid : randomUUID;

        return randomUUID().toString;
    }

    /// Open the conversation: set the client up, then give it the prompt.
    void begin()
    {
        import std.conv : to;

        auto request = Json(["subtype": Json("initialize"), "sdkMcpServers": Json([Json(TOOL_SERVER)]),
            // A hook, not a permission: the client lets read-only commands through without asking leave.
            "hooks": Json(["PreToolUse": Json([Json(["matcher": Json(null), "hookCallbackIds": Json([Json("hook_0")])])])])]);
        if (spec.guidance.length) request["appendSystemPrompt"] = spec.guidance;
        send(Json(["type": Json("control_request"), "request_id": Json("init_" ~ (controlId++).to!string), "request": request]));
        initial = push(spec.prompt, null, null, null, 0);
    }

    private string push(string text, string priority, string asPrompt, long[] chats, long receipt)
    {
        ++unread;
        const id = newId();
        sent[id] = Sent(priority == "now", asPrompt, chats, receipt);
        order ~= id;
        auto message = Json(["type": Json("user"), "message": Json(["role": Json("user"), "content": Json(text)]), "parent_tool_use_id": Json(null), "uuid": Json(id)]);
        if (priority.length) message["priority"] = priority;
        send(message);
        return id;
    }

    /**
     * Put a message into the turn. One that arrives after all agents were paused is not shown to the agent: it
     * is kept as unanswered, so that the turn hands it back and it becomes the next turn, which waits for the resume.
     */
    bool steer(string text, bool urgent, string asPrompt, long[] chats, long receipt)
    {
        if (closed || stopping) return false;
        if (asPrompt.length && sink.held())
        {
            withhold(urgent, asPrompt, chats);
            return true;
        }
        push(text, urgent ? "now" : "next", asPrompt, chats, receipt);
        return true;
    }

    /// Keep a message the agent is not shown, to be handed back as unanswered.
    void withhold(bool urgent, string asPrompt, long[] chats)
    {
        const id = newId();
        sent[id] = Sent(urgent, asPrompt, chats);
        order ~= id;
        withheld[id] = true;
    }

    /**
     * Stop the turn: whatever the client reports after this, the turn was stopped by the host.
     *
     * The client is asked to interrupt the turn and its input stays open until it has. Were the input closed at
     * once, the model would go on calling tools for the seconds the client takes to leave, and each request for
     * leave that could no longer be answered would come back worded as a person's refusal, which the resumed agent
     * would believe. Messages the client has read and not started are cancelled with the turn; the host has them
     * as unanswered and queues them again. Whoever drives the turn closes it if the client does not end it in time.
     */
    void abort()
    {
        import std.conv : to;

        aborted = true;
        if (closed || stopping) return;
        stopping = true;
        stopRequest = "stop_" ~ (controlId++).to!string;
        send(Json(["type": Json("control_request"), "request_id": Json(stopRequest), "request": Json(["subtype": Json("interrupt"), "cancel_queued": Json(true)])]));
    }

    private string stopRequest;

    // ── what the client says ──

    /// Take one line from the client.
    void handle(string line)
    {
        Json m;
        try m = parseJsonString(line);
        catch (Exception) return;
        if (m.type != Json.Type.object || m["type"].type != Json.Type.string) return;
        switch (m["type"].get!string)
        {
        case "control_request": return control(m);
        case "control_response":
            // An interrupt the client refused will not end the turn: stop waiting for it.
            if (stopping && m.at("response").at("request_id") == stopRequest && m.at("response").at("subtype") == "error") closed = true;
            return;
        case "system": return told(m);
        case "user":
            // The echo of a message says the client has taken it in. It keeps the id it was given as the id of its own entry.
            if (m["isReplay"].type != Json.Type.bool_ || !m["isReplay"].get!bool || m["uuid"].type != Json.Type.string) return;
            const id = m["uuid"].get!string;
            if (m.at("message").at("content").type == Json.Type.string)
            {
                if (unread > 0) --unread;
                replayed[id] = true;
            }
            if (auto mine = id in sent)
                if (!mine.taken && id !in withheld)
                {
                    mine.taken = true;
                    sink.received(mine.receipt, id);
                }
            return;
        case "rate_limit_event":
            const info = m["rate_limit_info"];
            if (info.type != Json.Type.object) return;
            rejected = info["status"] == "rejected" ? info : Json.undefined;
            if (info["status"] != "allowed") sink.usageMoved();
            return;
        case "assistant": return said(m);
        case "result": return result(m);
        default: return;
        }
    }

    // What the client says of itself: that it has begun, or that it was refused a model and uses another.
    private void told(Json m)
    {
        static string str(Json v) => v.type == Json.Type.string ? v.get!string : null;
        void changed(string reason, bool lasts)
        {
            // A change for a subagent or a side question alone is its own. The client says nothing of the first here, and marks the second.
            if (m["scope"] == "local" || str(m["parent_tool_use_id"]).length) return;
            const to = str(m["fallback_model"]);
            if (to.length) sink.modelMoved(ModelChange(str(m["original_model"]), to, reason, str(m["content"]).strip, lasts, str(m["uuid"])));
        }

        switch (str(m["subtype"]))
        {
        case "init":
            if (m["session_id"].type == Json.Type.string) sink.started(m["session_id"].get!string, str(m["model"]), null);
            return;
        // The client goes on with the other model, but only until it is started with the first one again.
        case "model_refusal_fallback": return changed("safeguards", true);
        case "model_refusal_no_fallback":
            flagged = str(m["api_refusal_category"]);
            return;
        case "model_consent_fallback": return changed("credits", true);
        // For this turn: it asks for the first model again in the next.
        case "model_fallback":
            switch (str(m["trigger"]))
            {
            case "overloaded": return changed("overload", false);
            case "server_error", "last_resort": return changed("error", false);
            case "model_not_found": return changed("not_found", false);
            case "permission_denied", "model_blocked": return changed("no_access", false);
            default: return changed("other", false);
            }
        default: return;
        }
    }

    private void said(Json m)
    {
        import std.datetime.systime : Clock;
        import std.datetime.timezone : UTC;
        import headcount.db : timestamp;

        const usage = m.at("message").at("usage");
        // Calls made by subagents have prefixes of their own and say nothing of this session's cache.
        if (usage.type == Json.Type.object && (m["parent_tool_use_id"].type == Json.Type.undefined || m["parent_tool_use_id"].type == Json.Type.null_))
        {
            if (firstUse.type == Json.Type.undefined) firstUse = usage;
            lastUse = usage;
            lastAt = timestamp(Clock.currTime(UTC()));
        }
        const content = m.at("message").at("content");
        if (content.type != Json.Type.array) return;
        foreach (block; content)
        {
            if (block.type != Json.Type.object) continue;
            if (block["type"] == "text" && block["text"].type == Json.Type.string && block["text"].get!string.strip.length)
                sink.note("THINKS " ~ block["text"].get!string.strip);
            else if (block["type"] == "tool_use" && block["name"].type == Json.Type.string && !block["name"].get!string.startsWith("mcp__" ~ TOOL_SERVER ~ "__"))
            {
                const input = block["input"].toString;
                sink.note("USES " ~ block["name"].get!string ~ " " ~ input[0 .. input.length > 400 ? 400 : $]);
            }
        }
    }

    private static Nullable!long count(Json v) => v.type == Json.Type.int_ || v.type == Json.Type.float_ ? Nullable!long(v.to!long) : Nullable!long.init;

    private void result(Json m)
    {
        import std.regex : ctRegex, replaceFirst;

        const made = m.at("usage").at("cache_creation");
        if (made.type == Json.Type.object)
        {
            if (!count(made["ephemeral_5m_input_tokens"]).isNull) wrote5m = wrote5m.get(0) + count(made["ephemeral_5m_input_tokens"]).get;
            if (!count(made["ephemeral_1h_input_tokens"]).isNull) wrote1h = wrote1h.get(0) + count(made["ephemeral_1h_input_tokens"]).get;
        }
        // The totals are for the whole session; the latest real reading wins.
        if (m["total_cost_usd"].type == Json.Type.int_ || m["total_cost_usd"].type == Json.Type.float_)
        {
            Totals t = {cost: m["total_cost_usd"].to!double};
            if (m["modelUsage"].type == Json.Type.object && m["modelUsage"].length)
            {
                long input, output, read, made_;
                foreach (string model, use; m["modelUsage"])
                {
                    input += count(use.at("inputTokens")).get(0);
                    output += count(use.at("outputTokens")).get(0);
                    read += count(use.at("cacheReadInputTokens")).get(0);
                    made_ += count(use.at("cacheCreationInputTokens")).get(0);
                }
                t.input = input;
                t.output = output;
                t.cache_read = read;
                t.cache_write = made_;
            }
            if (t.usable) totals = t;
        }
        // A result names the messages it consumed. A client that does not is taken to have consumed all it echoed.
        if (m["user_message_uuids"].type == Json.Type.array)
            foreach (id; m["user_message_uuids"]) { if (id.type == Json.Type.string) answered[id.get!string] = true; }
        else
            foreach (id; replayed.byKey) answered[id] = true;
        const failed = m["subtype"] != "success" || (m["is_error"].type == Json.Type.bool_ && m["is_error"].get!bool);
        if (!failed && unread == 0) completed = true;
        // An urgent message interrupts the turn in progress. When it lands before the model has said anything the client
        // reports that turn as failed and then runs the message as a new turn. That is a message taken, not a failure.
        const reason = m["terminal_reason"].type == Json.Type.string ? m["terminal_reason"].get!string : null;
        const steeredOff = failed && m["subtype"] == "error_during_execution" && !aborted && (reason == "aborted_streaming" || reason == "aborted_tools")
            && order.any!(id => sent[id].urgent && id !in answered && id !in withheld);
        if (steeredOff) sink.note("INTERRUPTED by an urgent message; the turn continues on it");
        else if (failed)
        {
            if (m["subtype"] == "success")
            {
                const text = m["result"].type == Json.Type.string ? m["result"].get!string : m["result"].toString;
                error = text[0 .. text.length > 500 ? 500 : $];
                // It has gone through the models it may use by now.
                if (m["stop_reason"] == "refusal" || isSafetyStop(text))
                    stop = SafetyStop(flagged.length ? flagged : "other", text.replaceFirst(ctRegex!`^API Error: `, "").replaceFirst(ctRegex!(`\n\n(Details|Request ID): .*`, "s"), "").strip,
                        linkIn(text), true);
            }
            else
            {
                error = m["subtype"].type == Json.Type.string ? m["subtype"].get!string : "error";
                if (m["errors"].type == Json.Type.array && m["errors"].length)
                    error ~= ": " ~ m["errors"].byValue.map!(e => e.type == Json.Type.string ? e.get!string : e.toString).join("; ");
            }
            closed = true;
        }
        // Otherwise a message arrived too late for this turn, and the client starts another on it.
        else if (unread == 0 || stopping) closed = true;
        else settled = true;
    }

    // What the client asks of us.
    private void control(Json m)
    {
        const id = m["request_id"];
        const request = m["request"];
        if (request.type != Json.Type.object) return;
        void answer(Json response) => send(Json(["type": Json("control_response"), "response": Json(["subtype": Json("success"), "request_id": id, "response": response])]));
        void refuse(string why) => send(Json(["type": Json("control_response"), "response": Json(["subtype": Json("error"), "request_id": id, "error": Json(why)])]));

        try
        {
            switch (request["subtype"].type == Json.Type.string ? request["subtype"].get!string : "")
            {
            case "mcp_message":
                if (request["server_name"] != TOOL_SERVER) return refuse("No such tool server");
                auto reply = sink.tools(request["message"]);
                return answer(Json(["mcp_response": reply.isNull ? Json(["jsonrpc": Json("2.0"), "result": Json.emptyObject, "id": Json(0)]) : reply.get]));
            case "can_use_tool":
                auto decision = permit(request);
                if (request["tool_use_id"].type == Json.Type.string) decision["toolUseID"] = request["tool_use_id"];
                return answer(decision);
            case "hook_callback":
                return answer(hook(request["input"]));
            default:
                return refuse("Unsupported control request");
            }
        }
        catch (Exception e) refuse(e.msg);
    }

    // Leave to use a tool: the agent's own tools always, a write only where the session may write.
    private Json permit(Json request)
    {
        import std.path : absolutePath, buildNormalizedPath;

        static Json allow(Json input) => Json(["behavior": Json("allow"), "updatedInput": input.type == Json.Type.object ? input : Json.emptyObject]);
        static Json deny(string why) => Json(["behavior": Json("deny"), "message": Json(why)]);

        const tool = request["tool_name"].type == Json.Type.string ? request["tool_name"].get!string : "";
        const input = request["input"];
        if (tool.startsWith("mcp__" ~ TOOL_SERVER ~ "__")) return allow(input);
        if (FILE_WRITE_TOOLS.canFind(tool))
        {
            string target;
            foreach (key; ["file_path", "notebook_path"])
                if (!target.length && input.at(key).type == Json.Type.string) target = input[key].get!string;
            if (!target.length) return deny(sink.refusal(null));
            const why = sink.refusal(buildNormalizedPath(absolutePath(target, spec.cwd.length ? spec.cwd : spec.home)));
            return why.length ? deny(why) : allow(input);
        }
        if (tool == "Bash" && request["blocked_path"].type == Json.Type.string)
        {
            const why = sink.refusal(request["blocked_path"].get!string);
            if (why.length) return deny(why);
        }
        return allow(input);
    }

    // What starts in the background can outlive the turn and call tools after the host has closed the input.
    private static Json hook(Json input)
    {
        if (input.type != Json.Type.object || input["hook_event_name"] != "PreToolUse") return Json.emptyObject;
        const tool = input["tool_name"].type == Json.Type.string ? input["tool_name"].get!string : "";
        const given = input["tool_input"];
        const background = given.type == Json.Type.object ? given["run_in_background"] : Json.undefined;
        const isBackground = background.type == Json.Type.bool_ && background.get!bool;
        const notForeground = !(background.type == Json.Type.bool_ && !background.get!bool);
        if (BACKGROUND_TOOLS.canFind(tool) || isBackground || (tool == "Agent" && (notForeground || (given.type == Json.Type.object && given["isolation"] == "remote"))))
            return Json(["hookSpecificOutput": Json(["hookEventName": Json("PreToolUse"), "permissionDecision": Json("deny"), "permissionDecisionReason": Json(NO_BACKGROUND)])]);
        return Json.emptyObject;
    }

    // ── how it went ──

    /**
     * The turn's result, once the client has gone. `failure` is what ended it when that was not the client's own
     * report: it would not start, or it died.
     */
    TurnResult finish(string failure = null)
    {
        import std.datetime.systime : SysTime;
        import std.datetime.timezone : UTC;
        import std.regex : ctRegex, matchFirst, replaceFirst;
        import headcount.db : timestamp;

        closed = true;
        TurnResult r;
        // The client may report something useful and then die with nothing to say; its own report is kept.
        r.error = aborted ? "aborted by host" : error.length ? error : completed ? null : failure;
        r.completed = completed;
        if (!aborted && error.length) r.stop = stop;
        r.totals = totals;
        r.cache.cache_write_5m = wrote5m;
        r.cache.cache_write_1h = wrote1h;
        if (firstUse.type == Json.Type.object)
        {
            r.cache.first_cache_read = count(firstUse["cache_read_input_tokens"]);
            r.cache.first_cache_write = count(firstUse["cache_creation_input_tokens"]);
        }
        if (lastUse.type == Json.Type.object)
        {
            r.cache.context_tokens = count(lastUse["input_tokens"]).get(0) + count(lastUse["cache_read_input_tokens"]).get(0)
                + count(lastUse["cache_creation_input_tokens"]).get(0) + count(lastUse["output_tokens"]).get(0);
            r.cache.last_call_at = lastAt;
        }
        foreach (id; order)
        {
            const s = sent[id];
            if (id in answered) r.answeredChats ~= s.chats;
            else if (s.asPrompt.length) r.unanswered ~= Unanswered(s.asPrompt, s.chats.dup);
        }

        const refused = rejected.type == Json.Type.object;
        if (r.error != "aborted by host" && ((refused && !completed) || isLimitError(r.error)))
        {
            TurnLimit limit;
            const kind = refused && rejected["rateLimitType"].type == Json.Type.string ? rejected["rateLimitType"].get!string : "";
            if (refused && (rejected["resetsAt"].type == Json.Type.int_ || rejected["resetsAt"].type == Json.Type.float_))
            {
                // Given in seconds or in milliseconds.
                const at = rejected["resetsAt"].to!long;
                limit.until = timestamp(SysTime.fromUnixTime(at < 1_000_000_000_000 ? at : at / 1000, UTC()));
            }
            if (kind.length) limit.reason = LIMIT_NAMES.get(kind, kind) ~ " limit";
            else if (r.error.length)
            {
                const cut = r.error.replaceFirst(ctRegex!(`^.*?(you'?ve hit|usage limit|rate limit)`, "i"), "$1");
                limit.reason = cut[0 .. cut.length > 160 ? 160 : $];
            }
            else limit.reason = "usage limit reached";
            // Never attribute an ambiguous refusal to whatever happened to be full at the last poll.
            limit.windowKnown = true;
            if (refused)
            {
                const scope_ = rejected["limitScope"], code = rejected["errorCode"];
                bool absent(const Json j) => j.type == Json.Type.undefined || j.type == Json.Type.null_ || j == "";
                if (!absent(code)) limit.reason = code == "credits_required" ? "Claude credits required" : "Claude refusal of unknown scope";
                else if (absent(scope_) && ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"].canFind(kind))
                    limit.window = "claude:" ~ kind;
                else if (kind == "seven_day" && scope_ == "model:Fable")
                    limit.window = "claude:model:Fable";
                else if (limit.reason == "weekly limit") limit.reason = "Claude weekly refusal of unknown scope";
            }
            else if (r.error == "You've hit your Fable limit" || r.error.startsWith("You've hit your Fable limit · resets "))
                limit.window = "claude:model:Fable";
            limit.initialUnanswered = initial !in answered;
            r.limit = limit;
        }
        return r;
    }
}

unittest
{
    assert(claudeArgs(TurnSpec(home: "H", cwd: "H", model: "claude-opus-5-5", resume: "abc", network: false)) == ["--output-format", "stream-json", "--verbose",
        "--input-format", "stream-json", "--model", "claude-opus-5-5", "--permission-prompt-tool=stdio", "--resume", "abc", "--disallowedTools",
        "Monitor,ScheduleWakeup,CronCreate,CronDelete,CronList,RemoteTrigger,WebFetch,WebSearch", "--mcp-config", `{"mcpServers":{"harness":{"type":"sdk","name":"harness"}}}`,
        "--setting-sources", "", "--strict-mcp-config", "--permission-mode", "default", "--replay-user-messages"]);
    assert(claudeArgs(TurnSpec(home: "H", cwd: "W", additionalDirs: ["A"], effort: "high")).canFind(["--add-dir", "A", "--add-dir", "H"]));

    // A client played by hand: what we wrote is collected, and what it says is fed in.
    static final class Host : TurnSink
    {
        string[] notes;
        string session;
        bool paused, moved;
        void started(string session, string model, string transcript) { this.session = session ~ "/" ~ model; }
        string[] recall(string session) => null;
        void note(string line) { notes ~= line; }
        Nullable!Json tools(Json message)
        {
            if (message["id"].type == Json.Type.undefined) return Nullable!Json.init;
            return Nullable!Json(Json(["jsonrpc": Json("2.0"), "id": message["id"], "result": Json(["echo": message["method"]])]));
        }
        string refusal(string path) => path.canFind("outside") || !path.length ? "No writing there." : null;
        bool held() => paused;
        bool keepsBack() => false;
        void usageMoved() { moved = true; }
        const(ModelChange)[] changes;
        void modelMoved(const ModelChange change) { changes ~= change; }
        long[] receipts;
        string[] marks;
        void wrote(string session, const string[] entries, bool seeded) {}

        void received(long receipt, string mark) { receipts ~= receipt; marks ~= mark; }
    }

    Json[] wrote;
    auto host = new Host;
    version (Windows) enum home = `C:\home`;
    else enum home = "/home";
    ClaudeTurn turn(string prompt = "Count the rows.")
    {
        wrote = null;
        auto t = new ClaudeTurn(TurnSpec(prompt: prompt, home: home, cwd: home, guidance: "Be brief."), host, (line) { wrote ~= parseJsonString(line); });
        t.begin();
        return t;
    }

    void say(ClaudeTurn t, Json m) => t.handle(m.toString);
    Json ask(ClaudeTurn t, Json request)
    {
        say(t, Json(["type": Json("control_request"), "request_id": Json("q"), "request": request]));
        assert(wrote[$ - 1]["type"] == "control_response" && wrote[$ - 1]["response"]["request_id"] == "q");
        return wrote[$ - 1]["response"];
    }

    Json done(string[] took, string subtype = "success", double cost = 0.5)
    {
        return Json(["type": Json("result"), "subtype": Json(subtype), "is_error": Json(subtype != "success"), "total_cost_usd": Json(cost),
            "user_message_uuids": Json(took.map!(u => Json(u)).array),
            "modelUsage": Json(["m": Json(["inputTokens": Json(100), "outputTokens": Json(10), "cacheReadInputTokens": Json(5), "cacheCreationInputTokens": Json(1)])])]);
    }

    Json echo(string id) => Json(["type": Json("user"), "isReplay": Json(true), "uuid": Json(id), "message": Json(["role": Json("user"), "content": Json("x")])]);

    // It opens by setting the client up, then gives the prompt.
    auto t = turn();
    assert(wrote.length == 2 && wrote[0]["request"]["subtype"] == "initialize" && wrote[0]["request"]["appendSystemPrompt"] == "Be brief."
        && wrote[0]["request"]["sdkMcpServers"][0] == "harness" && wrote[1]["type"] == "user" && wrote[1]["message"]["content"] == "Count the rows.");
    const first = wrote[1]["uuid"].get!string;

    // The client's tool traffic is answered through the sink, a notification with an empty answer.
    say(t, Json(["type": Json("system"), "subtype": Json("init"), "session_id": Json("n-1"), "model": Json("opus")]));
    assert(host.session == "n-1/opus");
    assert(ask(t, Json(["subtype": Json("mcp_message"), "server_name": Json("harness"), "message": Json(["jsonrpc": Json("2.0"), "id": Json(4), "method": Json("tools/list")])]))
        ["response"]["mcp_response"]["result"]["echo"] == "tools/list");
    assert(ask(t, Json(["subtype": Json("mcp_message"), "server_name": Json("harness"), "message": Json(["jsonrpc": Json("2.0"), "method": Json("notifications/initialized")])]))
        ["response"]["mcp_response"]["id"] == 0);
    assert(ask(t, Json(["subtype": Json("mcp_message"), "server_name": Json("other"), "message": Json.emptyObject]))["subtype"] == "error");

    // Leave: its own tools always; a write only where the session may write; a path the shell was stopped at likewise.
    Json leave(string tool, Json input, string blocked = null)
    {
        auto request = Json(["subtype": Json("can_use_tool"), "tool_name": Json(tool), "input": input, "tool_use_id": Json("tu")]);
        if (blocked.length) request["blocked_path"] = blocked;
        return ask(t, request)["response"];
    }

    assert(leave("mcp__harness__whoami", Json.emptyObject)["behavior"] == "allow" && leave("Read", Json(["file_path": Json("outside")]))["behavior"] == "allow");
    auto wrote_ = leave("Write", Json(["file_path": Json("notes.txt")]));
    assert(wrote_["behavior"] == "allow" && wrote_["updatedInput"]["file_path"] == "notes.txt" && wrote_["toolUseID"] == "tu");
    assert(leave("Edit", Json(["file_path": Json("outside/x")]))["message"] == "No writing there." && leave("Write", Json.emptyObject)["behavior"] == "deny");
    assert(leave("Bash", Json(["command": Json("ls")]))["behavior"] == "allow" && leave("Bash", Json(["command": Json("ls")]), "outside")["behavior"] == "deny");

    // Nothing may be started that outlives the turn.
    Json hooked(string tool, Json input) => ask(t, Json(["subtype": Json("hook_callback"), "callback_id": Json("hook_0"),
        "input": Json(["hook_event_name": Json("PreToolUse"), "tool_name": Json(tool), "tool_input": input])]))["response"];
    assert(hooked("Bash", Json(["command": Json("ls")])).length == 0 && hooked("Bash", Json(["run_in_background": Json(true)]))["hookSpecificOutput"]["permissionDecision"] == "deny");
    assert(hooked("Agent", Json.emptyObject).length == 1 && hooked("Agent", Json(["run_in_background": Json(false)])).length == 0 && hooked("CronCreate", Json.emptyObject).length == 1);

    // What the agent says and does is noted, its own tools apart.
    say(t, Json(["type": Json("assistant"), "message": Json(["usage": Json(["input_tokens": Json(7), "cache_read_input_tokens": Json(90), "output_tokens": Json(3)]),
        "content": Json([Json(["type": Json("text"), "text": Json(" Looking. ")]), Json(["type": Json("tool_use"), "name": Json("Bash"), "input": Json(["command": Json("ls")])]),
            Json(["type": Json("tool_use"), "name": Json("mcp__harness__whoami"), "input": Json.emptyObject])])])]));
    assert(host.notes == ["THINKS Looking.", `USES Bash {"command":"ls"}`]);

    // The turn is over when a result arrives with nothing unread: the prompt echoed, and the result naming it.
    say(t, echo(first));
    assert(!t.closed);
    say(t, done([first]));
    assert(t.closed);
    auto r = t.finish();
    assert(!r.error.length && r.completed && r.totals.get.cost.get == 0.5 && r.totals.get.input.get == 100 && r.cache.first_cache_read.get == 90
        && r.cache.context_tokens.get == 100 && !r.unanswered.length && r.limit.isNull);

    // A message put in while it works keeps the turn open past the first result, until a result takes it too.
    t = turn();
    host.receipts = null;
    host.marks = null;
    const prompt = wrote[1]["uuid"].get!string;
    assert(t.steer("[notice]", false, "As a prompt.", [7], 11) && wrote[$ - 1]["priority"] == "next" && wrote[$ - 1]["message"]["content"] == "[notice]");
    const steered = wrote[$ - 1]["uuid"].get!string;
    say(t, echo(prompt));
    say(t, done([prompt]));
    assert(!t.closed);
    // Each echo tells the host once that the client took the text in, and by what id its entry will be known.
    assert(host.receipts == [0L] && host.marks == [prompt]);
    say(t, echo(steered));
    say(t, echo(steered));
    say(t, done([steered]));
    assert(host.receipts == [0L, 11] && host.marks == [prompt, steered]);
    assert(t.closed && t.finish().answeredChats == [7L] && !t.steer("late", false, "late", null, 12));

    // One the turn never took is handed back as it would read as a prompt; one withheld by a pause likewise, without being shown.
    t = turn();
    t.steer("[notice]", true, "As a prompt.", [7], 13);
    assert(wrote[$ - 1]["priority"] == "now");
    host.paused = true;
    const before = wrote.length;
    assert(t.steer("[held]", false, "Held back.", [9], 14) && wrote.length == before);
    host.paused = false;
    say(t, done([wrote[1]["uuid"].get!string], "error_during_execution"));
    r = t.finish();
    assert(r.error == "error_during_execution" && r.unanswered == [Unanswered("As a prompt.", [7]), Unanswered("Held back.", [9])] && !r.completed);

    // An urgent message that cuts the turn short is a message taken, not a failure.
    t = turn();
    t.steer("[urgent]", true, "Urgent.", null, 15);
    auto cut = done(null, "error_during_execution");
    cut["terminal_reason"] = "aborted_streaming";
    say(t, cut);
    assert(!t.closed && host.notes[$ - 1] == "INTERRUPTED by an urgent message; the turn continues on it");

    // Another model put in the place of the one asked for: for good after a refusal, for the turn after an outage. A side question's is not the session's.
    t = turn();
    Json fallback(string kind, string key, string value) => Json(["type": Json("system"), "subtype": Json(kind), key: Json(value),
        "original_model": Json("claude-fable-5-2"), "fallback_model": Json("claude-opus-4-8"), "content": Json("Flagged. ")]);
    say(t, fallback("model_refusal_fallback", "scope", "session"));
    foreach (kind; ["model_refusal_fallback", "model_consent_fallback", "model_fallback"])
    {
        say(t, fallback(kind, "scope", "local"));
        say(t, fallback(kind, "parent_tool_use_id", "toolu_1"));
    }
    say(t, fallback("model_refusal_fallback", "direction", "retry"));
    say(t, fallback("model_consent_fallback", "uuid", "f-1"));
    foreach (trigger; ["overloaded", "model_not_found", "server_error", "permission_denied", "new_one"]) say(t, fallback("model_fallback", "trigger", trigger));
    say(t, Json(["type": Json("system"), "subtype": Json("model_fallback"), "trigger": Json("overloaded")]));
    assert(host.changes[0] == ModelChange("claude-fable-5-2", "claude-opus-4-8", "safeguards", "Flagged.", true));
    assert(host.changes[2].before == "f-1");
    assert(host.changes.map!(c => c.reason).array == ["safeguards", "safeguards", "credits", "overload", "not_found", "error", "no_access", "other"]
        && host.changes.map!(c => c.lasts).array == [true, true, true, false, false, false, false, false]);

    // A refusal with no model left to answer: the provider's words apart from the client's, and what it was taken for.
    t = turn();
    say(t, Json(["type": Json("system"), "subtype": Json("model_refusal_no_fallback"), "original_model": Json("claude-opus-4-8"), "api_refusal_category": Json("cyber")]));
    auto refusedResult = done([wrote[1]["uuid"].get!string]);
    refusedResult["is_error"] = true;
    refusedResult["stop_reason"] = "refusal";
    refusedResult["result"] = "API Error: Opus 4.8's safeguards flagged this message. Learn more: https://support.claude.com/en/articles/14604842.\n\nDetails: `[cyber]`\n\nRequest ID: req_1";
    say(t, refusedResult);
    r = t.finish();
    assert(r.stop.get == SafetyStop("cyber", "Opus 4.8's safeguards flagged this message. Learn more: https://support.claude.com/en/articles/14604842.",
        "https://support.claude.com/en/articles/14604842", true) && r.error.startsWith("API Error: ") && !r.completed);

    // A limit the client refused for is reported with its window and reset, and that the prompt never got through.
    t = turn();
    say(t, Json(["type": Json("rate_limit_event"), "rate_limit_info": Json(["status": Json("rejected"), "rateLimitType": Json("seven_day"), "resetsAt": Json(1_800_000_000)])]));
    say(t, done(null, "error_during_execution"));
    r = t.finish();
    assert(host.moved && r.limit.get.reason == "weekly limit" && r.limit.get.window == "claude:seven_day" && r.limit.get.windowKnown && r.limit.get.initialUnanswered
        && r.limit.get.until == "2027-01-15T08:00:00.000Z");
    // One known only from the error is a limit of no known window.
    t = turn();
    r = t.finish("Claude exited: You've hit your usage limit for the week");
    assert(r.limit.get.reason == "You've hit your usage limit for the week" && r.limit.get.windowKnown && !r.limit.get.window.length);
    t = turn();
    r = t.finish("You've hit your Fable limit");
    assert(r.limit.get.window == "claude:model:Fable");
    foreach (scope_; [Json("model:Fable"), Json("unrecognized"), Json.emptyObject])
    {
        t = turn();
        say(t, Json(["type": Json("rate_limit_event"), "rate_limit_info": Json(["status": Json("rejected"), "rateLimitType": Json("seven_day"), "limitScope": scope_])]));
        r = t.finish();
        assert(r.limit.get.windowKnown && r.limit.get.window == (scope_ == "model:Fable" ? "claude:model:Fable" : ""));
    }
    t = turn();
    say(t, parseJsonString(`{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","rateLimitType":"seven_day","errorCode":"credits_required"}}`));
    r = t.finish();
    assert(!r.limit.get.window.length && r.limit.get.reason == "Claude credits required");

    // A turn the host stops is stopped, whatever the client reported last.
    t = turn();
    say(t, done(null, "error_during_execution"));
    t.abort();
    assert(t.finish().error == "aborted by host" && t.finish().limit.isNull);
    // It is asked to interrupt, and heard out until it has: nothing more goes in, and its end closes the turn.
    t = turn();
    t.abort();
    assert(wrote[$ - 1]["request"]["subtype"] == "interrupt" && wrote[$ - 1]["request"]["cancel_queued"] == true && t.stopping && !t.closed);
    const asked = wrote.length;
    t.abort();
    assert(wrote.length == asked && !t.steer("late", false, "late", null, 16));
    say(t, done(null, "error_during_execution"));
    assert(t.closed && t.finish().error == "aborted by host");
    // A client that refuses the interrupt is not waited for.
    t = turn();
    t.abort();
    say(t, Json(["type": Json("control_response"), "response": Json(["subtype": Json("error"), "request_id": wrote[$ - 1]["request_id"], "error": Json("no")])]));
    assert(t.closed);
}

/// How long the client is given to go once its input is closed, before it is killed.
private enum GRACE = 10.seconds;
/// How long the client is given to end a turn it was asked to interrupt, before its input is closed anyway.
private enum INTERRUPT_GRACE = 5.seconds;

/**
 * A turn in a Claude Code process.
 */
final class ClaudeRun : LiveTurn
{
    private TurnSpec spec;
    private TurnSink sink;
    private string[] command;
    private Inbox inbox;

    /// `command` is what starts the client; its arguments for the turn are added to it.
    this(TurnSpec spec, TurnSink sink, string[] command = ["claude"])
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
        import core.time : Duration, MonoTime;
        import std.conv : to;

        Child child;
        auto turn = new ClaudeTurn(spec, sink, (line) { if (child !is null) child.write(line); });
        // Whatever was put in and never reached the conversation is handed back with the rest.
        TurnResult end(string failure)
        {
            foreach (left; inbox.close())
                if (left.kind == Heard.Kind.steer && left.asPrompt.length) turn.withhold(left.urgent, left.asPrompt, left.chats);
            return turn.finish(failure);
        }

        import std.process : environment;

        // With no environment given it has this process's own.
        auto env = spec.env.length ? cast(string[string]) spec.env.dup : environment.toAA;
        env["CLAUDE_CODE_ENTRYPOINT"] = "sdk-ts";
        if (spec.profile.length) env["CLAUDE_CONFIG_DIR"] = spec.profile;
        const cwd = spec.cwd.length ? spec.cwd : spec.home;
        try child = new Child(confined(spec.sight, spec.home, cwd, env, command ~ claudeArgs(spec)), env, cwd, inbox);
        catch (Exception e) return end("Claude Code could not be started: " ~ e.msg);

        turn.begin();
        MonoTime deadline;
        bool interrupting;
        for (bool gone; !gone;)
        {
            if (turn.closed && child.listening)
            {
                child.closeInput();
                deadline = MonoTime.currTime + GRACE;
            }
            else if (turn.stopping && !turn.closed && !interrupting)
            {
                interrupting = true;
                deadline = MonoTime.currTime + INTERRUPT_GRACE;
            }
            const waitingOut = !child.listening || (turn.stopping && !turn.closed);
            const heard = inbox.take(waitingOut ? deadline - MonoTime.currTime : Duration.max);
            final switch (heard.kind)
            {
            case Heard.Kind.line: turn.handle(heard.text); break;
            case Heard.Kind.gone: gone = true; break;
            case Heard.Kind.abort: turn.abort(); break;
            case Heard.Kind.steer:
                if (!turn.steer(heard.text, heard.urgent, heard.asPrompt, heard.chats.dup, heard.receipt) && heard.asPrompt.length) turn.withhold(heard.urgent, heard.asPrompt, heard.chats.dup);
                break;
            case Heard.Kind.nothing:
                // It did not end the turn it was asked to interrupt: close its input after all.
                if (child.listening)
                {
                    turn.closed = true;
                    break;
                }
                // It was told nothing more is coming and is still there.
                child.kill();
                deadline = MonoTime.currTime + GRACE;
                break;
            }
        }
        const status = child.finish();
        const said = child.complaint;
        return end(status == 0 ? "Claude Code exited before the turn finished"
                : "Claude Code process exited with code " ~ status.to!string ~ (said.length ? ": " ~ said[$ > 500 ? $ - 500 : 0 .. $] : ""));
    }
}

unittest
{
    import std.file : mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import std.process : thisProcessID;
    import std.conv : to;

    static final class Quiet : TurnSink
    {
        void started(string session, string model, string transcript) {}
        string[] recall(string session) => null;
        void note(string line) {}
        Nullable!Json tools(Json message) => Nullable!Json.init;
        string refusal(string path) => null;
        bool held() => false;
        bool keepsBack() => false;
        void usageMoved() {}
        void modelMoved(const ModelChange change) {}
            void wrote(string session, const string[] entries, bool seeded) {}

            void received(long receipt, string mark) {}
    }

    const dir = buildPath(tempDir, "headcount-claudeturn-" ~ thisProcessID.to!string);
    mkdirRecurse(dir);
    scope (exit) rmdirRecurse(dir);
    auto spec = TurnSpec(prompt: "Hello.", home: dir, cwd: dir);

    // A client that cannot be started is a failed turn, and a message already put in is handed back.
    auto missing = new ClaudeRun(spec, new Quiet, [buildPath(dir, "no-such-client")]);
    assert(missing.steer("[notice]", false, "As a prompt.", [3], 17));
    auto r = missing.run();
    assert(r.error.startsWith("Claude Code could not be started: ") && r.unanswered == [Unanswered("As a prompt.", [3])] && !missing.steer("late", false, "late", null, 18));

    // A client that reports a failure and goes: its own report is the error.
    version (Windows)
    {
        const script = buildPath(dir, "client.cmd");
        write(script, "@echo {\"type\":\"result\",\"subtype\":\"error_max_turns\",\"is_error\":true}\r\n");
        string[] command = ["cmd", "/c", script];
    }
    else
    {
        const script = buildPath(dir, "client.sh");
        write(script, "echo '{\"type\":\"result\",\"subtype\":\"error_max_turns\",\"is_error\":true}'\n");
        string[] command = ["sh", script];
    }
    r = new ClaudeRun(spec, new Quiet, command).run();
    assert(r.error == "error_max_turns" && !r.completed && r.limit.isNull);

    // One that goes without a word.
    version (Windows) write(script, "@exit /b 3\r\n");
    else write(script, "exit 3\n");
    r = new ClaudeRun(spec, new Quiet, command).run();
    assert(r.error == "Claude Code process exited with code 3");

    // Against the real client, when asked for: it costs a call to the model, so it is not part of the usual run.
    import std.process : environment;

    if (environment.get("HEADCOUNT_LIVE_CLAUDE", "").length)
    {
        static final class Live : TurnSink
        {
            string session;
            string[] notes;
            void started(string session, string model, string transcript) { this.session = session; }
            string[] recall(string session) => null;
            void note(string line) { notes ~= line; }
            Nullable!Json tools(Json m)
            {
                if (m["id"].type == Json.Type.undefined) return Nullable!Json.init;
                auto result = m["method"] == "initialize" ? Json(["protocolVersion": m["params"]["protocolVersion"], "capabilities": Json(["tools": Json.emptyObject]),
                    "serverInfo": Json(["name": Json("harness"), "version": Json("0")])]) : Json(["tools": Json.emptyArray]);
                return Nullable!Json(Json(["jsonrpc": Json("2.0"), "id": m["id"], "result": result]));
            }
            string refusal(string path) => null;
            bool held() => false;
            bool keepsBack() => false;
            void usageMoved() {}
            void modelMoved(const ModelChange change) {}
            void wrote(string session, const string[] entries, bool seeded) {}

            void received(long receipt, string mark) {}
        }

        import std.stdio : writeln;

        auto live = new Live;
        r = new ClaudeRun(TurnSpec(prompt: "Reply with the single word ready.", home: dir, cwd: dir, guidance: "You are being checked. Say nothing else."), live).run();
        writeln("live Claude turn: ", r, " session ", live.session, " notes ", live.notes);
        assert(!r.error.length && r.completed && live.session.length && r.totals.get.usable && !r.unanswered.length, r.error);
    }
}

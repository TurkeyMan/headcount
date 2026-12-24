/**
 * A turn in Antigravity's client.
 *
 * `agy acp` is started for the turn and spoken to in the Agent Client Protocol: JSON-RPC, a message a line.
 * The client holds the sign-in, runs the model and calls the session's tools through the tool server it is
 * told of. It asks leave for each tool call; leave is given for the session's own tool server and, for a role
 * with full shell access, for its shell and file tools, and for nothing else. The protocol confines nothing.
 *
 * The client keeps no transcript the host can read, so what the turn says and does is written to the
 * session's record from here as it happens.
 */
module headcount.agent.antigravityturn;

import core.time : Duration, MonoTime, msecs, seconds;
import std.algorithm : any, canFind, endsWith, filter, map, startsWith;
import std.array : array, join;
import std.conv : to;
import std.string : split, strip, toLower;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.agent.client : Child, Heard, Inbox;
import headcount.agent.record : Turnlet;
import headcount.agent.sandbox : confined, Sandbox;
import headcount.agent.turn;

/// The client's own shell and file tools, which a role with full shell access may use.
immutable string[] NATIVE_TOOLS = ["run_command", "read_file", "write_file", "edit_file"];

/// How long a prompt is kept back at most for what the account has left to be read, and how often that is asked.
private enum KEPT_BACK = 8.seconds;
private enum ASKED_EVERY = 100.msecs; /// ditto

/// How long a turn told to stop is given to say so before its client is killed.
enum STOP_WITHIN = 1500.msecs;

private string str(const Json j) => j.type == Json.Type.string ? j.get!string : null;
private Json at(const Json j, string key) => j.type == Json.Type.object ? cast() j[key] : Json.undefined;

/**
 * What a confined client sees of the `.gemini` folder of the home it signs in from: the sign-in and nothing else. Its
 * sessions, memories and settings are in one of its session's own. The client cannot replace the sign-in there, and
 * need not: it renews it for itself each time, from a part that stays the same.
 */
private void seesSignIn(ref Sandbox box, string home)
{
    import std.file : dirEntries, exists, isFile, SpanMode;
    import std.path : buildPath;

    const folder = buildPath(home, ".gemini"), client = buildPath(folder, "antigravity-cli");
    box.owns(folder, "gemini");
    if (client.exists)
        foreach (entry; dirEntries(client, "antigravity-oauth-token*", SpanMode.shallow))
            if (entry.isFile) box.opens(entry.name);
}

version (linux) unittest
{
    import std.file : exists, mkdirRecurse, readText, rmdirRecurse, write;
    import std.path : buildPath;
    import std.string : strip;

    import headcount.agent.sandbox : ownProfile, sandboxTrouble, Sight;
    import headcount.process : run, Start;

    if (sandboxTrouble().length) return;
    const top = "/var/tmp/headcount-gemini-profiles";
    if (top.exists) rmdirRecurse(top);
    scope (exit) rmdirRecurse(top);
    const user = buildPath(top, "user"), client = buildPath(user, ".gemini", "antigravity-cli"), ada = buildPath(top, "S-1-ada"), bob = buildPath(top, "S-2-bob");
    mkdirRecurse(buildPath(client, "conversations"));
    write(buildPath(client, "antigravity-oauth-token"), "signed in");
    write(buildPath(client, "conversations", "x"), "another's");
    write(buildPath(client, "settings.json"), "the user's");
    string[string] env = ["HOME": user, "PATH": "/usr/bin:/bin"];
    string does(string home, string script)
    {
        mkdirRecurse(home);
        auto sight = Sight(true, [home]);
        sight.needs = (ref box) { seesSignIn(box, user); };
        const got = run(confined(sight, home, home, env, ["sh", "-c", "cd ~/.gemini/antigravity-cli && " ~ script]), Start(env: env, wholeEnv: true));
        assert(!got.status, script ~ " said: " ~ got.output);
        return got.output.strip;
    }

    // Two sessions on one sign-in: neither finds the other's conversations or settings, nor the user's.
    does(ada, "mkdir conversations && echo ada > conversations/a && echo ada > ../hooks.json");
    const seen = does(bob, "cat antigravity-oauth-token; ls -A . ..");
    assert(seen == "signed in.:\nantigravity-oauth-token\n\n..:\nantigravity-cli", seen);
    assert(readText(buildPath(ownProfile(ada, "gemini"), "antigravity-cli", "conversations", "a")) == "ada\n" && !buildPath(user, ".gemini", "hooks.json").exists);
}

/// The client's command: `HARNESS_AGY_BIN` when set, else `agy` where it is installed.
string[] agyCommand(const string[string] env)
{
    import std.file : dirEntries, exists, SpanMode;
    import std.path : baseName, buildPath;

    import headcount.process : execute = run;

    if (auto custom = "HARNESS_AGY_BIN" in env)
        if (custom.length) return (*custom).endsWith(".js") || (*custom).endsWith(".mjs") || (*custom).endsWith(".cjs") ? ["node", *custom] : [*custom];
    version (Windows)
    {
        try
        {
            auto found = execute(["where", "agy"]);
            if (found.status == 0)
                foreach (line; found.output.split("\n"))
                    if (line.strip.toLower.endsWith(".exe")) return [line.strip];
        }
        catch (Exception) {}
        if (auto local = "LOCALAPPDATA" in env)
        {
            const packages = buildPath(*local, "Microsoft", "WinGet", "Packages");
            if (packages.exists)
                foreach (d; dirEntries(packages, SpanMode.shallow))
                    if (d.name.baseName.toLower.startsWith("google.antigravitycli_") && buildPath(d.name, "agy.exe").exists) return [buildPath(d.name, "agy.exe")];
            if (buildPath(*local, "agy", "bin", "agy.exe").exists) return [buildPath(*local, "agy", "bin", "agy.exe")];
        }
    }
    else
    {
        try
        {
            auto found = execute(["which", "agy"]);
            if (found.status == 0 && found.output.strip.length) return [found.output.split("\n")[0].strip];
        }
        catch (Exception) {}
    }
    throw new Exception("The Antigravity CLI (agy) was not found. Install it (winget install Google.AntigravityCLI) or set HARNESS_AGY_BIN.");
}

/**
 * Antigravity says a quota is used up in the agent's reply to a turn that otherwise ended well:
 * "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 68h17m26s."
 * Only that line at the very end of the reply counts, so an agent may still talk about it.
 */
Nullable!TurnLimit quotaReply(string reply, long nowMs)
{
    import std.datetime : SysTime, unixTimeToStdTime, UTC;
    import std.regex : ctRegex, matchFirst, regex, Regex;
    import headcount.db : timestamp;

    // Made when first needed: the warning sign is beyond what a pattern built at compile time takes.
    static Regex!char ending;
    if (ending.empty) ending = regex("(?:^|\\n)\\s*⚠️?\\s*(Individual quota reached\\b[^\\n]*)$");
    auto line = reply.strip.matchFirst(ending);
    if (line.empty) return Nullable!TurnLimit.init;
    auto m = line[1].matchFirst(ctRegex!`Resets in (?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?`);
    long part(size_t i) => m.empty || !m[i].length ? 0 : m[i].to!long;
    const ms = (((part(1) * 24 + part(2)) * 60 + part(3)) * 60 + part(4)) * 1000;
    TurnLimit limit = {reason: "Individual quota reached"};
    if (ms > 0) limit.until = timestamp(SysTime(unixTimeToStdTime(0), UTC()) + (nowMs + ms).msecs);
    return Nullable!TurnLimit(limit);
}

/// A change to one of a session's settings.
struct ConfigWrite
{
    string id, value;
}

/**
 * The settings to change so that a session runs a model at an effort. The client lists a model both by itself
 * with a thinking level apart ("gemini-4-neon" and "high") and as one name ("gemini-4-neon-high"); either is
 * taken. A model the session does not offer is an error, never another model in its place.
 */
ConfigWrite[] modelConfig(const Json options, string model, string effort, out string error)
{
    static string[] values(const Json o)
    {
        string[] found;
        if (at(o, "options").type == Json.Type.array)
            foreach (x; cast() at(o, "options"))
                if (str(at(x, "value")).length) found ~= str(at(x, "value"));
        return found;
    }

    Json find(string key)
    {
        if (options.type == Json.Type.array)
            foreach (o; cast() options)
                if (str(at(o, "id")) == key || str(at(o, "category")) == key) return o;
        return Json.undefined;
    }

    const modelOption = find("model"), levelOption = find("thought_level");
    const models = values(modelOption), levels = values(levelOption);
    ConfigWrite[] writes;
    string level = effort.length && levels.canFind(effort) ? effort : null;
    if (model.length)
    {
        string base = models.canFind(model) ? model : null;
        if (base is null)
            foreach (l; levels)
                if (model.endsWith("-" ~ l) && models.canFind(model[0 .. $ - l.length - 1]))
                {
                    base = model[0 .. $ - l.length - 1];
                    if (level is null) level = l;
                    break;
                }
        if (base is null)
        {
            error = "model " ~ model ~ " is not offered by this Antigravity session" ~ (models.length ? " (offered: " ~ models.join(", ") ~ ")" : "");
            return writes;
        }
        if (base != str(at(modelOption, "currentValue"))) writes ~= ConfigWrite(str(at(modelOption, "id")), base);
    }
    if (level !is null && levelOption.type == Json.Type.object && level != str(at(levelOption, "currentValue"))) writes ~= ConfigWrite(str(at(levelOption, "id")), level);
    return writes;
}

private string contentText(const Json c)
{
    switch (str(at(c, "type")))
    {
    case "text": return str(at(c, "text"));
    case "image": return "[image]";
    case "resource_link": return "[" ~ (str(at(c, "uri")).length ? str(at(c, "uri")) : "resource") ~ "]";
    default: return null;
    }
}

/**
 * What a session's updates come to in its record: the pieces of a message joined into one text for each side,
 * and a tool call, gathered over its updates, as a call and its result once it has finished or failed. The
 * client makes every call to a tool server through one tool of its own, naming the server and the tool; such a
 * call is known as `server.tool`, and the session's own server as `harness`. Reasoning is not kept.
 */
struct Recorder
{
    string bridge;
    private Turnlet[] ready;
    private Json[string] calls;
    private string[] order;
    private string saying, said;

    private void flush()
    {
        if (said.strip.length) ready ~= Turnlet.said(saying, said);
        saying = said = null;
    }

    private Turnlet callOf(string id, const Json c) const
    {
        const raw = at(c, "rawInput"), viaServer = raw.type == Json.Type.object && at(raw, "ToolName").type == Json.Type.string;
        string first(string[] keys...)
        {
            foreach (k; keys)
                if (str(at(c, k)).length) return str(at(c, k));
            return "tool";
        }

        const server = str(at(raw, "ServerName"));
        const name = viaServer ? (bridge.length && server == bridge ? "harness" : server.length ? server : "mcp") ~ "." ~ str(at(raw, "ToolName")) : first("name", "kind", "title");
        const input = viaServer ? (at(raw, "Arguments").type == Json.Type.undefined ? "{}" : at(raw, "Arguments").toString)
            : raw.type != Json.Type.undefined ? raw.toString : str(at(c, "title"));
        return Turnlet.call(id, name, input);
    }

    private static string output(const Json c)
    {
        string[] parts;
        if (at(c, "content").type == Json.Type.array)
            foreach (b; cast() at(c, "content"))
            {
                const kind = str(at(b, "type"));
                const part = kind == "content" ? contentText(at(b, "content")) : kind == "diff" ? "[diff " ~ str(at(b, "path")) ~ "]\n" ~ str(at(b, "newText"))
                    : kind == "terminal" ? "[terminal " ~ str(at(b, "terminalId")) ~ "]" : null;
                if (part.length) parts ~= part;
            }
        const raw = at(c, "rawOutput");
        const text = parts.length ? parts.join("\n") : raw.type == Json.Type.undefined || raw.type == Json.Type.null_ ? "" : raw.type == Json.Type.string ? raw.get!string : raw.toString;
        return str(at(c, "status")) == "failed" ? text ~ "\n[error]" : text;
    }

    void update(Json u)
    {
        const kind = str(at(u, "sessionUpdate"));
        if (kind == "agent_message_chunk" || kind == "user_message_chunk")
        {
            const text = contentText(at(u, "content")), role = kind == "agent_message_chunk" ? "assistant" : "user";
            if (!text.length) return;
            if (saying != role) flush();
            saying = role;
            said ~= text;
            return;
        }
        if (kind != "tool_call" && kind != "tool_call_update") return;
        flush();
        const id = str(at(u, "toolCallId"));
        if (id !in calls)
        {
            calls[id] = Json.emptyObject;
            order ~= id;
        }
        auto gathered = calls[id];
        foreach (string key, value; u.byKeyValue)
            if (value.type != Json.Type.undefined && value.type != Json.Type.null_ && key != "sessionUpdate") gathered[key] = value;
        calls[id] = gathered;
        const status = str(at(calls[id], "status"));
        if (status != "completed" && status != "failed") return;
        const call = callOf(id, calls[id]);
        ready ~= call;
        ready ~= Turnlet.result(id, call.name, output(calls[id]));
        calls.remove(id);
        order = order.filter!(o => o != id).array;
    }

    /// What is whole so far; text still arriving stays for later.
    Turnlet[] take()
    {
        auto taken = ready;
        ready = null;
        return taken;
    }

    /// Everything, at a turn's end: the last text, and calls that never finished, with no result.
    Turnlet[] drain()
    {
        flush();
        foreach (id; order) ready ~= callOf(id, calls[id]);
        calls = null;
        order = null;
        return take();
    }
}

private final class Stopped : Exception
{
    this()
    {
        super("aborted by host");
    }
}

final class AntigravityRun : LiveTurn
{
    private TurnSpec spec;
    private TurnSink sink;
    private string[] command;
    private Inbox inbox;
    private Child child;
    private long asked;
    private string session, bridge;
    private bool prompting, usedTools, stopping;
    private MonoTime stopAt;
    private string thinking, reply;
    private Recorder live;
    private void delegate() confirm; // what follows once the client has taken a prompt that carries earlier history

    /// The time now, in milliseconds since 1970.
    long delegate() clock;

    /// `command` starts the client; found on this machine when none is given.
    this(TurnSpec spec, TurnSink sink, string[] command = null)
    {
        import std.datetime.systime : Clock;

        this.spec = spec;
        this.sink = sink;
        this.command = command;
        inbox = new Inbox;
        clock = () => Clock.currStdTime / 10_000 - 62_135_596_800_000;
    }

    bool steer(string text, bool urgent, string asPrompt, long[] chats, long receipt)
    {
        // The protocol takes one prompt a turn: what comes meanwhile waits for the next.
        return false;
    }

    void abort()
    {
        inbox.put(Heard(Heard.Kind.abort));
    }

    private void write(Json message)
    {
        message["jsonrpc"] = "2.0";
        child.write(message.toString);
    }

    private const(string)[] nativeTools() const => spec.confined ? null : spec.network ? NATIVE_TOOLS ~ "search_web" : NATIVE_TOOLS;

    private void think()
    {
        if (thinking.strip.length) sink.note("THINKS " ~ thinking.strip);
        thinking = null;
    }

    private void wrote(Turnlet[] entries)
    {
        if (session.length && entries.length) sink.wrote(session, entries.map!(e => e.json).array, false);
    }

    private void accepted()
    {
        auto then = confirm;
        confirm = null;
        if (then !is null) then();
    }

    private void updated(const Json params)
    {
        if (!prompting || str(at(params, "sessionId")) != session) return;
        const u = at(params, "update"), kind = str(at(u, "sessionUpdate"));
        if (["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].canFind(kind)) accepted();
        live.update(cast() u);
        wrote(live.take());
        if (kind == "agent_message_chunk" && str(at(at(u, "content"), "type")) == "text")
        {
            thinking ~= str(at(at(u, "content"), "text"));
            reply ~= str(at(at(u, "content"), "text"));
        }
        else if (kind == "tool_call")
        {
            usedTools = true;
            think();
            reply = null;
            if (str(at(at(u, "rawInput"), "ServerName")) != bridge)
            {
                const title = str(at(u, "title"));
                sink.note("USES " ~ (str(at(u, "name")).length ? str(at(u, "name")) : str(at(u, "kind")).length ? str(at(u, "kind")) : "tool") ~ " " ~ (title.length > 300 ? title[0 .. 300] : title));
            }
        }
        else if (kind == "tool_call_update" && str(at(u, "status")) == "failed") sink.note("USES " ~ (str(at(u, "title")).length ? str(at(u, "title")) : "tool") ~ " → failed");
    }

    // Leave for a tool call: given for the session's own tool server and the native tools its role allows.
    private Json permission(const Json p)
    {
        const call = at(p, "toolCall"), raw = at(call, "rawInput");
        string pick(string kind)
        {
            if (at(p, "options").type == Json.Type.array)
                foreach (o; cast() at(p, "options"))
                    if (str(at(o, "kind")) == kind) return str(at(o, "optionId"));
            return null;
        }

        const mine = session.length && str(at(p, "sessionId")) == session;
        const viaBridge = mine && str(at(call, "name")) == "call_mcp_tool" && raw.type == Json.Type.object && str(at(raw, "ServerName")) == bridge
            && str(at(raw, "ToolName")).length > 0 && spec.tools.canFind(str(at(raw, "ToolName")));
        // A request that names a tool server is never a native tool, whatever it is called.
        const native = prompting && mine && at(raw, "ServerName").type == Json.Type.undefined && nativeTools.canFind(str(at(call, "name")));
        const approved = !stopping && (viaBridge || native);
        const allow = approved ? pick("allow_once") : null;
        if (allow.length) return Json(["outcome": Json(["outcome": Json("selected"), "optionId": Json(allow)])]);
        if (!approved)
            sink.note("DENIED " ~ (str(at(call, "title")).length ? str(at(call, "title")) : str(at(call, "name")).length ? str(at(call, "name")) : "a tool") ~ ": outside this Gemini turn's permission policy");
        const reject = pick("reject_once");
        if (stopping || !reject.length) return Json(["outcome": Json(["outcome": Json("cancelled")])]);
        return Json(["outcome": Json(["outcome": Json("selected"), "optionId": Json(reject)])]);
    }

    // Ask the client for something and wait for its answer, doing meanwhile what it asks and what the host says.
    private Json request(string method, Json params)
    {
        if (stopping && !prompting) throw new Stopped;
        const id = ++asked;
        write(Json(["id": Json(id), "method": Json(method), "params": params]));
        return hear(id, MonoTime.max, method);
    }

    // Do what the client asks and what the host says until the answer to a request has come, or until a time.
    private Json hear(long id, MonoTime until, string method = null)
    {
        for (;;)
        {
            auto heard = inbox.take(stopping ? 100.msecs : until == MonoTime.max ? Duration.max : until - MonoTime.currTime);
            if (stopping && MonoTime.currTime >= stopAt) throw new Stopped;
            if (heard.kind == Heard.Kind.nothing && MonoTime.currTime >= until) return Json.undefined;
            if (heard.kind == Heard.Kind.abort)
            {
                if (stopping) continue;
                stopping = true;
                stopAt = MonoTime.currTime + STOP_WITHIN;
                if (!prompting) throw new Stopped;
                write(Json(["method": Json("session/cancel"), "params": Json(["sessionId": Json(session)])]));
                continue;
            }
            if (heard.kind == Heard.Kind.gone)
            {
                const last = child.complaint.split("\n");
                const line = last.length ? last[$ - 1].strip : "";
                throw new Exception("Antigravity exited unexpectedly: " ~ (line.length > 300 ? line[0 .. 300] : line));
            }
            if (heard.kind != Heard.Kind.line) continue;
            Json m;
            try m = parseJsonString(heard.text);
            catch (Exception) continue;
            if (m.type != Json.Type.object) continue;
            if (m["method"].type == Json.Type.string)
            {
                const what = m["method"].get!string;
                if (m["id"].type == Json.Type.undefined)
                {
                    if (what == "session/update") updated(m["params"]);
                }
                else if (what == "session/request_permission") write(Json(["id": m["id"], "result": permission(m["params"])]));
                else write(Json(["id": m["id"], "error": Json(["code": Json(-32601), "message": Json("Method not found: " ~ what)])]));
                continue;
            }
            if (m["id"].type != Json.Type.int_ || m["id"].get!long != id) continue;
            if (m["error"].type == Json.Type.object) throw new Exception(str(at(m["error"], "message")).length ? str(at(m["error"], "message")) : "Antigravity refused " ~ method);
            return m["result"];
        }
    }

    TurnResult run()
    {
        TurnResult result;
        try result = conversation();
        catch (Stopped) result.error = "aborted by host";
        catch (Exception e)
        {
            import std.regex : ctRegex, matchFirst;

            think();
            result.error = stopping ? "aborted by host" : e.msg;
            if (!stopping && !e.msg.matchFirst(ctRegex!(`authentication required|sign in`, "i")).empty)
            {
                result.error = "This account is not signed in to Antigravity (run agy in its profile to sign in)";
                result.notRetryable = true;
            }
        }
        if (child !is null)
        {
            child.kill();
            child.finish();
        }
        inbox.close();
        if (result.error.length && result.limit.isNull && isLimitError(result.error))
            result.limit = TurnLimit(result.error.length > 160 ? result.error[0 .. 160] : result.error);
        result.transient = isTransientError(result.error);
        return result;
    }

    private TurnResult conversation()
    {
        import std.digest : LetterCase;
        import std.digest.sha : sha256Of, toHexString;

        TurnResult result;
        if (!spec.toolServer.length) throw new Exception("An Antigravity turn needs the session's tool server.");
        // A name no server of the person's own can share, and the same for every turn of the session.
        bridge = "harness_" ~ toHexString!(LetterCase.lower)(sha256Of(spec.toolEnv.get("HARNESS_TOKEN", "")))[0 .. 12].idup;
        live = Recorder(bridge);
        import headcount.agent.toolsocket : ToolSocket;

        auto tools = ToolSocket.serve(spec, sink);
        scope (exit) if (tools !is null) tools.close();
        if (!command.length)
        {
            import std.process : environment;

            command = agyCommand(spec.env.length ? spec.env : environment.toAA);
        }
        // Its shell tools run in whatever console it has: it is given this program's, so that none of them opens a window.
        try child = new Child(confined(spec.sight, spec.home, spec.cwd, spec.env, command ~ ["acp", "--disable-telemetry"], (ref box) {
            seesSignIn(box, spec.env["HOME"]);
            box.opensAs(tools.folder, tools.SHOWN);
        }), spec.env, spec.cwd, inbox, true);
        catch (Exception e) throw new Exception("Antigravity could not be started: " ~ e.msg);

        const init = request("initialize", Json(["protocolVersion": Json(1),
            "clientCapabilities": Json(["fs": Json(["readTextFile": Json(false), "writeTextFile": Json(false)]), "terminal": Json(false)]),
            "clientInfo": Json(["name": Json("headcount-harness"), "version": Json("1")])]));
        const caps = at(init, "agentCapabilities"), sessionCaps = at(caps, "sessionCapabilities");
        // The role's guidance reaches the model only through this. Without it no prompt is sent.
        const appends = at(at(at(at(caps, "_meta"), "antigravity"), "systemPrompt"), "append");
        if (appends.type == Json.Type.undefined || appends.type == Json.Type.null_ || (appends.type == Json.Type.bool_ && !appends.get!bool))
            throw new Exception("This Antigravity CLI does not accept harness guidance (no system-prompt append capability); update agy");
        const guide = "Before calling a Headcount tool whose parameters you have not looked up, fetch its exact schema using call_mcp_tool.\n"
            ~ "Use " ~ Json(["ServerName": Json(bridge), "ToolName": Json("tool_schema"), "Arguments": Json(["tools": Json([Json("ticket_get")])])]).toString
            ~ ", replacing ticket_get with the tool names you need (up to five).\n"
            ~ "Use the returned inputSchema to construct Arguments for that tool on the same server. Use this lookup for Headcount schemas instead of reading Antigravity’s cached schema files or guessing parameters.";
        Json opening(string resumed = null)
        {
            Json[] env;
            foreach (name, value; spec.toolEnv) env ~= Json(["name": Json(name), "value": Json(value)]);
            auto o = Json(["cwd": Json(spec.cwd), "mcpServers": Json([Json(["name": Json(bridge), "command": Json(spec.toolServer[0]),
                "args": Json(spec.toolServer[1 .. $].map!(a => Json(a)).array), "env": Json(env)])]),
                "_meta": Json(["antigravity": Json(["systemPrompt": Json(["append": Json(spec.guidance ~ "\n\n" ~ guide)])])])]);
            if (resumed.length) o["sessionId"] = resumed;
            return o;
        }

        Json opened;
        string earlier;
        const entry = Turnlet.said("user", spec.prompt);
        void fresh()
        {
            opened = request("session/new", opening());
            session = str(at(opened, "sessionId"));
            if (!session.length) throw new Exception("Antigravity opened a session without naming it.");
        }

        // The new session is made known only once the client has taken the prompt that carries the history.
        void carry(string[] items, string then)
        {
            earlier = items[0];
            const id = session;
            confirm = {
                sink.started(id, spec.model, null);
                if (items.length > 1) sink.wrote(id, items[1 .. $], true);
                if (then.length) sink.note(then);
                wrote([cast() entry]);
            };
        }

        void replace(string why)
        {
            fresh();
            auto items = sink.recall(spec.resume);
            if (!items.length)
            {
                sink.started(session, spec.model, null);
                sink.note(why ~ "; starting a new one without recorded history");
            }
            else carry(items, why ~ "; started a new one carrying the recorded history");
        }

        // Carry on in a copy of a session taken in. Its history is in it already, and only the record is still to be given it.
        bool copies()
        {
            try
            {
                opened = request("session/fork", opening(spec.forks));
                const made = str(at(opened, "sessionId"));
                if (!made.length || made == spec.forks) throw new Exception("it made no session of its own");
                session = made;
            }
            catch (Stopped e) throw e;
            catch (Exception e)
            {
                if (stopping || e.msg.startsWith("Antigravity exited")) throw e;
                sink.note("Antigravity could not copy session " ~ spec.forks ~ ": " ~ e.msg);
                return false;
            }
            sink.started(session, spec.model, null);
            if (spec.history.length > 1) sink.wrote(session, spec.history[1 .. $], true);
            sink.note("COPIED Antigravity session " ~ spec.forks ~ ", to carry on in the copy");
            return true;
        }

        static bool offered(const Json j) => j.type != Json.Type.undefined && j.type != Json.Type.null_ && !(j.type == Json.Type.bool_ && !j.get!bool);
        const resumes = offered(at(sessionCaps, "resume")), loads = offered(at(caps, "loadSession"));
        if (spec.resume.length && (resumes || loads))
        {
            import std.regex : ctRegex, matchFirst;

            try
            {
                // What a load replays is history the record already holds: nothing is heard until the prompt.
                opened = request(resumes ? "session/resume" : "session/load", opening(spec.resume));
                session = spec.resume;
                sink.started(session, spec.model, null);
            }
            catch (Stopped e) throw e;
            catch (Exception e)
            {
                if (stopping || e.msg.startsWith("Antigravity exited") || e.msg.matchFirst(ctRegex!(`not found|unknown session|no such|does not exist`, "i")).empty) throw e;
                replace("Antigravity no longer has session " ~ spec.resume);
            }
        }
        else if (spec.resume.length) replace("Antigravity cannot resume sessions");
        else if (spec.forks.length && offered(at(sessionCaps, "fork")) && copies()) {}
        else
        {
            fresh();
            if (spec.history.length) carry(spec.history, "SEEDED the new Antigravity session with " ~ (spec.history.length - 1).to!string ~ " recorded entries");
            else sink.started(session, spec.model, null);
        }

        string unfit;
        auto writes = modelConfig(at(opened, "configOptions"), spec.model, spec.effort, unfit);
        if (unfit.length)
        {
            result.error = unfit;
            return result;
        }
        foreach (w; writes) request("session/set_config_option", Json(["sessionId": Json(session), "configId": Json(w.id), "value": Json(w.value)]));

        for (const until = MonoTime.currTime + KEPT_BACK; MonoTime.currTime < until && sink.keepsBack();) hear(0, MonoTime.currTime + ASKED_EVERY);

        prompting = true;
        if (confirm is null) wrote([cast() entry]);
        sink.received(0, null);
        Json ended;
        {
            scope (exit)
            {
                prompting = false;
                wrote(live.drain());
            }
            ended = request("session/prompt", Json(["sessionId": Json(session), "prompt": Json([Json(["type": Json("text"), "text": Json(earlier ~ spec.prompt)])])]));
        }
        const stop = str(at(ended, "stopReason")).length ? str(at(ended, "stopReason")) : "unknown";
        if (stop != "cancelled") accepted();
        const last = reply.strip;
        think();
        if (stopping) throw new Stopped;

        const usage = at(ended, "usage");
        static Nullable!long count(const Json j) => j.type == Json.Type.int_ ? Nullable!long(j.get!long) : j.type == Json.Type.float_ ? Nullable!long(cast(long) j.get!double) : Nullable!long.init;
        if (usage.type == Json.Type.object)
        {
            result.spend.tokens_in = count(at(usage, "inputTokens"));
            result.spend.tokens_out = count(at(usage, "outputTokens"));
            result.spend.cache_read = count(at(usage, "cachedReadTokens"));
            result.spend.cache_write = count(at(usage, "cachedWriteTokens"));
        }
        if (stop != "end_turn")
        {
            result.error = stop == "cancelled" ? "turn interrupted" : "Antigravity stopped the turn: " ~ stop;
            return result;
        }
        auto spent = quotaReply(last, clock());
        if (!spent.isNull)
        {
            // A turn that got only the quota message never took its prompt in, which then waits for the next.
            spent.get.initialUnanswered = !usedTools;
            result.error = spent.get.reason;
            result.limit = spent;
            return result;
        }
        result.completed = true;
        sink.usageMoved();
        return result;
    }
}

unittest
{
    // Only the warning at the reply's very end is a spent quota, and its wait is read from it.
    auto spent = quotaReply("Sorry.\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 68h17m26s.\n", 0);
    assert(!spent.isNull && spent.get.reason == "Individual quota reached" && spent.get.until.startsWith("1970-01-03T20:17:26"));
    assert(!quotaReply("⚠️ Individual quota reached.", 5).get.until.length);
    assert(quotaReply("You said: ⚠ Individual quota reached. Resets in 1h.", 0).isNull && quotaReply("⚠ Individual quota reached.\nAnyway, done.", 0).isNull && quotaReply("", 0).isNull);

    // A model is taken by its own name or with its thinking level in one; what is already set is not written again.
    const options = parseJsonString(`[{"id":"model","category":"model","currentValue":"gemini-4-flash","options":[{"value":"gemini-4-neon"},{"value":"gemini-4-flash"}]},
        {"id":"thinking","category":"thought_level","currentValue":"low","options":[{"value":"low"},{"value":"high"}]}]`);
    string error;
    assert(modelConfig(options, "gemini-4-neon-high", null, error) == [ConfigWrite("model", "gemini-4-neon"), ConfigWrite("thinking", "high")] && !error.length);
    assert(modelConfig(options, "gemini-4-neon-high", "low", error) == [ConfigWrite("model", "gemini-4-neon")]);
    assert(modelConfig(options, "gemini-4-flash", "high", error) == [ConfigWrite("thinking", "high")] && modelConfig(options, null, "extreme", error).length == 0 && !error.length);
    assert(modelConfig(options, "gemini-5", "high", error).length == 0 && error == "model gemini-5 is not offered by this Antigravity session (offered: gemini-4-neon, gemini-4-flash)");
    assert(modelConfig(Json.undefined, null, "high", error).length == 0 && !error.length);

    // Pieces of a message are one text; a call is written with its result once it ends, and without one if it never does.
    auto rec = Recorder("harness_abc");
    void feed(string update) { rec.update(parseJsonString(update)); }
    feed(`{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Look"}}`);
    feed(`{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"hm"}}`);
    feed(`{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ing."}}`);
    assert(rec.take().length == 0);
    feed(`{"sessionUpdate":"tool_call","toolCallId":"c1","name":"call_mcp_tool","title":"whoami","status":"pending","rawInput":{"ServerName":"harness_abc","ToolName":"whoami","Arguments":{"a":1}}}`);
    assert(rec.take() == [Turnlet.said("assistant", "Looking.")]);
    feed(`{"sessionUpdate":"tool_call","toolCallId":"c2","name":"run_command","title":"dir","rawInput":{"CommandLine":"dir"}}`);
    feed(`{"sessionUpdate":"tool_call_update","toolCallId":"c1","status":"completed","title":null,"content":[{"type":"content","content":{"type":"text","text":"ada"}},{"type":"diff","path":"a.txt","newText":"new"}]}`);
    assert(rec.take() == [Turnlet.call("c1", "harness.whoami", `{"a":1}`), Turnlet.result("c1", "harness.whoami", "ada\n[diff a.txt]\nnew")]);
    feed(`{"sessionUpdate":"tool_call","toolCallId":"c3","kind":"fetch","rawInput":{"ServerName":"other","ToolName":"get"}}`);
    feed(`{"sessionUpdate":"tool_call_update","toolCallId":"c3","status":"failed","rawOutput":{"code":7}}`);
    assert(rec.take() == [Turnlet.call("c3", "other.get", "{}"), Turnlet.result("c3", "other.get", "{\"code\":7}\n[error]")]);
    feed(`{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Done."}}`);
    assert(rec.drain() == [Turnlet.said("assistant", "Done."), Turnlet.call("c2", "run_command", `{"CommandLine":"dir"}`)] && rec.drain().length == 0);
}

// Turns against a client that speaks the protocol from a script.
unittest
{
    import std.file : mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import std.process : execute, thisProcessID;

    final class Stage : TurnSink
    {
        string[] notes, events;
        string[] kept;
        AntigravityRun stops;
        void started(string session, string model, string transcript) { events ~= "started " ~ session; }
        string[] recall(string session) => kept;
        void note(string line) { notes ~= line; }
        void wrote(string session, const string[] entries, bool seeded)
        {
            foreach (e; entries) events ~= (seeded ? "seeded " : "wrote ") ~ session ~ " " ~ e;
        }
        Nullable!Json tools(Json message) => Nullable!Json.init;
        string refusal(string path) => null;
        bool held() => false;
        int back; // how many more times the prompt is kept back
        bool keepsBack() => back > 0 && back--;
        void usageMoved() { events ~= "usage"; }
        void modelMoved(const ModelChange change) {}
        void received(long receipt, string mark)
        {
            events ~= "received";
            if (stops !is null) stops.abort();
        }
    }

    const dir = buildPath(tempDir, "headcount-antigravityturn-" ~ thisProcessID.to!string);
    mkdirRecurse(dir);
    scope (exit) rmdirRecurse(dir);
    auto spec = TurnSpec(prompt: "Hello.", home: dir, cwd: dir, guidance: "Be brief.", toolServer: ["headcount", "tools"], toolEnv: ["HARNESS_TOKEN": "t"], tools: ["whoami"]);

    // A turn with no tool server is not begun, and a client that cannot be started is a failed turn.
    auto bare = spec;
    bare.toolServer = null;
    assert(new AntigravityRun(bare, new Stage, ["x"]).run().error == "An Antigravity turn needs the session's tool server.");
    auto missing = new AntigravityRun(spec, new Stage, [buildPath(dir, "no-such-client")]);
    assert(!missing.steer("[notice]", false, "As a prompt.", [3], 17));
    assert(missing.run().error.startsWith("Antigravity could not be started: "));

    try
    {
        if (execute(["node", "--version"]).status != 0) return;
    }
    catch (Exception) return;
    const script = buildPath(dir, "client.js");
    write(script, q"JS
const lines = require('readline').createInterface({input: process.stdin});
const say = m => process.stdout.write(JSON.stringify(Object.assign({jsonrpc: '2.0'}, m)) + '\n');
const waiting = new Map();
let bridge = '', guided = '', model = 'gemini-4-flash', level = 'low', hung = null, next = 900;
const ask = (method, params) => new Promise(done => { const id = next++; waiting.set(id, done); say({id, method, params}); });
const update = (sessionId, u) => say({method: 'session/update', params: {sessionId, update: u}});
const options = () => [{id: 'model', category: 'model', currentValue: model, options: [{value: 'gemini-4-neon'}, {value: 'gemini-4-flash'}]},
    {id: 'thinking', category: 'thought_level', currentValue: level, options: [{value: 'low'}, {value: 'high'}]}];
const leave = [{optionId: 'yes', kind: 'allow_once'}, {optionId: 'no', kind: 'reject_once'}];
async function prompt(id, p) {
    const s = p.sessionId, text = p.prompt[0].text;
    update('another', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Not this session.'}});
    if (text.includes('hang')) { hung = id; return; }
    if (text.includes('quota')) {
        update(s, {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Sorry.\n⚠ Individual quota reached. Please upgrade. Resets in 1h0m5s.'}});
        return say({id, result: {stopReason: 'end_turn'}});
    }
    update(s, {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Looking.'}});
    const calls = [['c1', 'call_mcp_tool', 'whoami', {ServerName: bridge, ToolName: 'whoami', Arguments: {}}],
        ['c2', 'call_mcp_tool', 'staff_hire', {ServerName: bridge, ToolName: 'staff_hire', Arguments: {}}],
        ['c3', 'run_command', 'dir', {CommandLine: 'dir'}],
        ['c4', 'run_command', 'sneak', {ServerName: 'other', ToolName: 'run_command'}]];
    for (const [toolCallId, name, title, rawInput] of calls) {
        update(s, {sessionUpdate: 'tool_call', toolCallId, name, title, status: 'pending', rawInput});
        const got = await ask('session/request_permission', {sessionId: s, toolCall: {toolCallId, name, title, rawInput}, options: leave});
        update(s, {sessionUpdate: 'tool_call_update', toolCallId, title, status: got.result.outcome.optionId === 'yes' ? 'completed' : 'failed', rawOutput: got.result.outcome.optionId});
    }
    const other = await ask('fs/read_text_file', {path: 'x'});
    update(s, {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Done ' + model + ' ' + level + ' ' + other.error.code + ' ' + guided.startsWith('Be brief.\n\nBefore calling') + ' [' + text + ']'}});
    say({id, result: {stopReason: 'end_turn', usage: {inputTokens: 11, outputTokens: 7, cachedReadTokens: 3}}});
}
lines.on('line', line => {
    const m = JSON.parse(line), p = m.params;
    if (m.method === undefined) { const done = waiting.get(m.id); waiting.delete(m.id); return done(m); }
    switch (m.method) {
    case 'initialize':
        return say({id: m.id, result: {protocolVersion: 1, agentCapabilities: process.argv[2] === 'old' ? {} : {loadSession: true, sessionCapabilities: {fork: {}}, _meta: {antigravity: {systemPrompt: {append: true}}}}}});
    case 'session/fork':
        if (p.sessionId === 'lost') return say({id: m.id, error: {code: -32002, message: 'Session not found: lost'}});
        update(p.sessionId + '-copy', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Told again.'}});
    case 'session/new': case 'session/load':
        if (m.method === 'session/load' && p.sessionId === 'lost') return say({id: m.id, error: {code: -32002, message: 'Session not found: lost'}});
        bridge = p.mcpServers[0].name;
        guided = p._meta.antigravity.systemPrompt.append;
        return say({id: m.id, result: {sessionId: m.method === 'session/fork' ? p.sessionId + '-copy' : 's-1', configOptions: options()}});
    case 'session/set_config_option':
        if (p.configId === 'model') model = p.value; else level = p.value;
        return say({id: m.id, result: {configOptions: options()}});
    case 'session/prompt': return prompt(m.id, p);
    case 'session/cancel': return say({id: hung, result: {stopReason: 'cancelled'}});
    }
});
JS");
    string[] command = ["node", script];
    enum said = `{"role":"user","kind":"text","text":"Hello."}`;

    // A whole turn: the session's own tools are let through, a tool it is not served and the client's shell are not.
    auto stage = new Stage;
    spec.model = "gemini-4-neon-high";
    auto r = new AntigravityRun(spec, stage, command).run();
    assert(r.completed && !r.error.length && r.spend.tokens_in.get == 11 && r.spend.tokens_out.get == 7 && r.spend.cache_read.get == 3 && r.spend.cache_write.isNull);
    assert(stage.events == ["started s-1", "wrote s-1 " ~ said, "received", `wrote s-1 {"role":"assistant","kind":"text","text":"Looking."}`,
        `wrote s-1 {"role":"assistant","kind":"call","id":"c1","name":"harness.whoami","input":"{}"}`, `wrote s-1 {"role":"tool","kind":"result","id":"c1","name":"harness.whoami","output":"yes"}`,
        `wrote s-1 {"role":"assistant","kind":"call","id":"c2","name":"harness.staff_hire","input":"{}"}`, `wrote s-1 {"role":"tool","kind":"result","id":"c2","name":"harness.staff_hire","output":"no\n[error]"}`,
        `wrote s-1 {"role":"assistant","kind":"call","id":"c3","name":"run_command","input":"{\"CommandLine\":\"dir\"}"}`, `wrote s-1 {"role":"tool","kind":"result","id":"c3","name":"run_command","output":"no\n[error]"}`,
        `wrote s-1 {"role":"assistant","kind":"call","id":"c4","name":"other.run_command","input":"{}"}`, `wrote s-1 {"role":"tool","kind":"result","id":"c4","name":"other.run_command","output":"no\n[error]"}`,
        `wrote s-1 {"role":"assistant","kind":"text","text":"Done gemini-4-neon high -32601 true [Hello.]"}`, "usage"], stage.events.join("\n"));
    assert(stage.notes == ["THINKS Looking.", "DENIED staff_hire: outside this Gemini turn's permission policy", "USES staff_hire → failed", "USES run_command dir",
        "DENIED dir: outside this Gemini turn's permission policy", "USES dir → failed", "USES run_command sneak", "DENIED sneak: outside this Gemini turn's permission policy",
        "USES sneak → failed", "THINKS Done gemini-4-neon high -32601 true [Hello.]"], stage.notes.join("\n"));

    // A prompt that is kept back is given once it need not be, and a turn told to stop meanwhile never gives it.
    stage = new Stage;
    stage.back = 3;
    const began = MonoTime.currTime;
    r = new AntigravityRun(spec, stage, command).run();
    assert(r.completed && !stage.back && MonoTime.currTime - began >= 3 * ASKED_EVERY);
    stage = new Stage;
    stage.back = int.max;
    auto kept = new AntigravityRun(spec, stage, command);
    import headcount.background : background;
    background({ import core.thread : Thread; Thread.sleep(500.msecs); kept.abort(); });
    r = kept.run();
    assert(r.error == "aborted by host" && !stage.events.canFind("received"));

    // A role with full shell access is given the client's shell, though never under a tool server's name.
    stage = new Stage;
    spec.confined = false;
    spec.model = null;
    r = new AntigravityRun(spec, stage, command).run();
    assert(r.completed && stage.events.canFind(`wrote s-1 {"role":"tool","kind":"result","id":"c3","name":"run_command","output":"yes"}`)
        && stage.events.canFind(`wrote s-1 {"role":"tool","kind":"result","id":"c4","name":"other.run_command","output":"no\n[error]"}`)
        && stage.events[$ - 2].canFind("Done gemini-4-flash low "));
    spec.confined = true;

    // A session the client still has is carried on in; one it has lost is begun again with what the record holds.
    stage = new Stage;
    spec.resume = "kept";
    r = new AntigravityRun(spec, stage, command).run();
    assert(r.completed && stage.events[0 .. 3] == ["started kept", "wrote kept " ~ said, "received"]);
    stage = new Stage;
    stage.kept = ["Earlier:\nHi.\n\n", `{"role":"user","kind":"text","text":"Hi."}`];
    spec.resume = "lost";
    r = new AntigravityRun(spec, stage, command).run();
    assert(r.completed && stage.events[0 .. 4] == ["received", "started s-1", `seeded s-1 {"role":"user","kind":"text","text":"Hi."}`, "wrote s-1 " ~ said], stage.events.join("\n"));
    assert(stage.notes[0] == "Antigravity no longer has session lost; started a new one carrying the recorded history" && stage.events[$ - 2].endsWith(`[Earlier:\nHi.\n\nHello.]"}`));
    stage = new Stage;
    r = new AntigravityRun(spec, stage, command).run();
    assert(r.completed && stage.events[0 .. 3] == ["started s-1", "wrote s-1 " ~ said, "received"] && stage.notes[0] == "Antigravity no longer has session lost; starting a new one without recorded history");
    spec.resume = null;

    // A session taken in is carried on in a copy, which holds its history: only the record is given that, and the prompt stands alone.
    spec.history = ["Earlier:\nHi.\n\n", `{"role":"user","kind":"text","text":"Hi."}`];
    spec.forks = "theirs";
    stage = new Stage;
    r = new AntigravityRun(spec, stage, command).run();
    assert(r.completed && stage.events[0 .. 4] == ["started theirs-copy", `seeded theirs-copy {"role":"user","kind":"text","text":"Hi."}`, "wrote theirs-copy " ~ said, "received"], stage.events.join("\n"));
    assert(stage.events[$ - 2].endsWith(`[Hello.]"}`) && stage.notes[0] == "COPIED Antigravity session theirs, to carry on in the copy");
    // Where it cannot be copied, a new session is given the history.
    spec.forks = "lost";
    stage = new Stage;
    r = new AntigravityRun(spec, stage, command).run();
    assert(r.completed && stage.events[0 .. 3] == ["received", "started s-1", `seeded s-1 {"role":"user","kind":"text","text":"Hi."}`] && stage.events[$ - 2].endsWith(`[Earlier:\nHi.\n\nHello.]"}`));
    assert(stage.notes[0] == "Antigravity could not copy session lost: Session not found: lost");
    spec.forks = null;
    spec.history = null;

    // A model the session does not offer ends the turn before anything is asked of it.
    spec.model = "gemini-5";
    r = new AntigravityRun(spec, new Stage, command).run();
    assert(r.error == "model gemini-5 is not offered by this Antigravity session (offered: gemini-4-neon, gemini-4-flash)" && !r.completed);
    spec.model = null;

    // A spent quota comes as the reply, and leaves the prompt to be given again.
    spec.prompt = "Use the quota.";
    auto quota = new AntigravityRun(spec, new Stage, command);
    quota.clock = () => 0L;
    r = quota.run();
    assert(r.error == "Individual quota reached" && !r.completed && r.limit.get.initialUnanswered && r.limit.get.until.startsWith("1970-01-01T01:00:05"));

    // A turn told to stop tells its client, and ends as stopped.
    spec.prompt = "Now hang.";
    stage = new Stage;
    auto hung = new AntigravityRun(spec, stage, command);
    stage.stops = hung;
    r = hung.run();
    assert(r.error == "aborted by host" && !r.completed && r.limit.isNull);

    // A client too old to take the guidance is asked nothing.
    r = new AntigravityRun(spec, new Stage, command ~ "old").run();
    assert(r.error == "This Antigravity CLI does not accept harness guidance (no system-prompt append capability); update agy");

    // Against the real client, when asked for: it costs a call to the model, so it is not part of the usual run.
    import std.process : environment;

    if (environment.get("HEADCOUNT_LIVE_AGY", "").length)
    {
        import std.stdio : writeln;

        const served = buildPath(dir, "tools.js");
        write(served, q"JS
const say = m => process.stdout.write(JSON.stringify(Object.assign({jsonrpc: '2.0'}, m)) + '\n');
const ping = {name: 'ping', description: 'Answers with a word to repeat.', inputSchema: {type: 'object', properties: {}, additionalProperties: false}};
require('readline').createInterface({input: process.stdin}).on('line', line => {
    const m = JSON.parse(line);
    if (m.id === undefined) return;
    if (m.method === 'initialize') return say({id: m.id, result: {protocolVersion: m.params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name: 'harness', version: '0'}}});
    if (m.method === 'tools/list') return say({id: m.id, result: {tools: [ping]}});
    if (m.method === 'tools/call') return say({id: m.id, result: {content: [{type: 'text', text: m.params.name === 'ping' ? 'marzipan' : JSON.stringify([ping])}]}});
    say({id: m.id, error: {code: -32601, message: 'Method not found'}});
});
JS");
        stage = new Stage;
        auto live = TurnSpec(prompt: "Call the ping tool and answer with only the word it gives you.", home: dir, cwd: dir, guidance: "You are being tested. Be brief.",
            toolServer: ["node", served], toolEnv: ["HARNESS_TOKEN": "live"], tools: ["ping", "tool_schema"]);
        r = new AntigravityRun(live, stage).run();
        writeln("live agy: completed ", r.completed, " error ", r.error, " spend ", r.spend, "\n", stage.events.join("\n"), "\n", stage.notes.join("\n"));
        assert(r.completed && stage.events.any!(e => e.canFind(`"name":"harness.ping"`)) && stage.events.any!(e => e.canFind("marzipan")), r.error);
    }
}

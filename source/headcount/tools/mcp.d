/**
 * The tools as an MCP server.
 *
 * An agent's client reaches the tools by the Model Context Protocol: JSON-RPC messages that ask what tools
 * there are and call them. This is that server with no transport of its own. It takes one message and
 * gives the answer to it, so the same code serves a client that speaks over the host's own channel to it,
 * over a child's standard streams, or over HTTP.
 *
 * A tool that refuses answers with its reason as an error result, which the model reads and acts on. Only a
 * message the server cannot make sense of is a protocol error.
 */
module headcount.tools.mcp;

import core.time : Duration, MonoTime, msecs, seconds;
import std.algorithm : all, canFind, filter, map;
import std.array : array;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.tools : BadArguments, callAgain, Caller, Output, Tools, WAITED_TOO_LONG, Waiting;
import headcount.tools.kits : explained, INTRODUCTION, Offer, offers, Resolved, resolve;

/// The protocol version answered when a client names none.
enum MCP_VERSION = "2025-06-18";

/// How long a call waits for work its tool queued for the host, and how often it looks.
enum SETTLE_WITHIN = 12.seconds, SETTLE_EVERY = 250.msecs;

/**
 * A call with work for the host in it, which may yet be done within the call. Either its tool queued the
 * work and answered with the operation, or the call itself is unfinished until the host has done its part.
 */
struct Queued
{
    string tool;
    long operation; /// zero unless the tool answered with one
    Waiting waiting; /// what is left of an unfinished call
    string key; /// who made an unfinished call, and with what
    MonoTime deadline; /// when an unfinished call is given up
    Json id; /// of the message that called

    bool unfinished() const => waiting !is null;
}

/// What a tool call is put down as in its session's log. A broadcast's arguments and errors can hold its text, which is kept out.
string toolLog(string name, Json args, string error = null, bool failed = false)
{
    if (name == "broadcast_notice") return "TOOL " ~ name ~ (failed ? " → ERROR" : "");
    return "TOOL " ~ name ~ " " ~ (args.type == Json.Type.undefined ? "{}" : args.toString) ~ (failed ? " → ERROR " ~ error : "");
}

/// The tool by which a session whose client does not keep the tools' schemas asks for them.
enum TOOL_SCHEMA_LOOKUP = "tool_schema";

final class McpServer
{
    private Tools tools;

    /// Told of each call, as a line for the session's log.
    void delegate(ref Caller, string line) record;

    /**
     * Asked first about each call. When it answers with text, that is the call's result and the tool is not run
     * here: a tool server in a process of its own hands some calls to the host this way. Null runs the tool.
     */
    string delegate(ref Caller, string name, Json args) relay;

    /// Told of a tool that failed in a way it did not mean to.
    void delegate(ref Caller, string tool, Throwable error) crashed;

    /*
     * Unfinished calls set down by callers whose wait for one answer ran out. The same call made again takes
     * its own up, with the ticket, the round and the links it began with, and its first deadline. One not
     * taken up soon is dropped.
     */
    private static struct Paused
    {
        Waiting waiting;
        MonoTime deadline, keptUntil;
    }

    private Paused[string] paused;

    this(Tools tools)
    {
        this.tools = tools;
    }

    private static Json refusal(string why) => Json(["content": Json([Json(["type": Json("text"), "text": Json(why)])]), "isError": Json(true)]);

    private static void drop(Waiting waiting)
    {
        // What cannot be dropped now, with the database busy, the host drops when its time is up.
        try waiting.retire();
        catch (Exception) {}
    }

    private void reap()
    {
        const now = MonoTime.currTime;
        foreach (key; paused.keys)
            if (paused[key].keptUntil <= now)
            {
                drop(paused[key].waiting);
                paused.remove(key);
            }
    }

    /// The tools a caller is offered.
    Offer[] offered(ref Caller caller) => offers(tools, caller);

    // An Antigravity session's client is not handed the schemas with the list, so the session asks for those it needs.
    private static bool looksUp(ref Caller caller)
    {
        return caller.session.value != 0 && caller.company.sessions.get(caller.session).runtime.get("") == "gemini";
    }

    private static Json lookup()
    {
        return Json(["name": Json(TOOL_SCHEMA_LOOKUP), "description": Json("Get the input schemas and descriptions of up to five Headcount tools by exact name."),
            "inputSchema": Json(["type": Json("object"), "additionalProperties": Json(false), "required": Json([Json("tools")]),
                "properties": Json(["tools": Json(["type": Json("array"), "minItems": Json(1), "maxItems": Json(5), "items": Json(["type": Json("string")])])])])]);
    }

    private Json schemas(ref Caller caller, Json args)
    {
        import headcount.company.types : fail;

        const sound = args.type == Json.Type.object && args.length == 1 && args["tools"].type == Json.Type.array && args["tools"].length >= 1 && args["tools"].length <= 5
            && args["tools"][].all!(t => t.type == Json.Type.string);
        if (!sound) fail("Bad arguments for " ~ TOOL_SCHEMA_LOOKUP ~ ": tools: give one to five tool names");
        auto mine = offered(caller);
        Json[] found;
        string[] seen;
        foreach (wanted; args["tools"])
        {
            const name = wanted.get!string;
            if (seen.canFind(name)) continue;
            seen ~= name;
            if (name == TOOL_SCHEMA_LOOKUP)
            {
                found ~= lookup();
                continue;
            }
            auto tool = mine.filter!(t => t.name == name);
            found ~= tool.empty ? Json(["name": Json(name), "error": Json("Tool is not available on this bridge")])
                : Json(["name": Json(name), "description": Json(tool.front.description), "inputSchema": tool.front.schema]);
        }
        return Json(["content": Json([Json(["type": Json("text"), "text": Json(Json(found).toString)])])]);
    }

    /// The content of a tool's result: its text, and an image after it when it gave one.
    static Json content(Output o)
    {
        import std.base64 : Base64;

        if (o.picture.isNull) return Json([Json(["type": Json("text"), "text": Json(o.text)])]);
        const p = o.picture.get;
        return Json([Json(["type": Json("text"), "text": Json(p.caption)]),
            Json(["type": Json("image"), "data": Json(cast(string) Base64.encode(p.data)), "mimeType": Json(p.mime)])]);
    }

    /// Call one tool for a caller, as a tool result. A refusal is a result too. A call that would wait for the host is dropped and refused.
    Json call(ref Caller caller, string name, Json args)
    {
        import headcount.company.types : UNSERVED;

        Queued queued;
        auto result = call(caller, name, args, queued);
        if (!queued.unfinished) return result;
        drop(queued.waiting);
        return refusal(UNSERVED);
    }

    /// ditto, and say when the tool queued work that `settled` may find done shortly.
    Json call(ref Caller caller, string name, Json args, out Queued queued)
    {
        import headcount.company.types : HeadcountError;

        const calledAs = name;
        const sent = args;
        const action = sent.type == Json.Type.object && sent["action"].type == Json.Type.string ? sent["action"].get!string : "";
        Resolved meant;
        try meant = resolve(tools, caller, name, args);
        catch (HeadcountError e)
        {
            // What the call would have carried is left out: there is no telling whether it was private.
            if (record !is null) record(caller, "TOOL " ~ name ~ " " ~ action ~ " → ERROR " ~ e.msg);
            return refusal(e.msg);
        }
        name = meant.tool;
        args = meant.args;
        if (meant.help.length)
        {
            if (record !is null) record(caller, toolLog(name, args));
            return Json(["content": content(Output(Json(meant.help)))]);
        }
        try
        {
            import std.conv : to;

            reap();
            if (name == TOOL_SCHEMA_LOOKUP && looksUp(caller))
            {
                auto found = schemas(caller, args);
                if (record !is null) record(caller, toolLog(name, args));
                return found;
            }
            const key = caller.staff.to!string ~ " " ~ caller.session.to!string ~ " " ~ name ~ " " ~ args.toString;
            const relayed = relay is null ? null : relay(caller, name, args);
            Output output;
            if (auto kept = key in paused)
            {
                queued = Queued(name, 0, kept.waiting, key, kept.deadline);
                paused.remove(key);
            }
            else output = relayed is null ? tools.call(caller, name, args, true) : Output(Json(relayed));
            if (output.waits) queued = Queued(name, 0, output.waiting, key, MonoTime.currTime + output.waiting.within);
            // Whoever waits on an unfinished call answers with what comes of it; this stands only until then.
            if (queued.unfinished) output = Output(Json(["status": Json("pending"), "next": Json(callAgain(name))]));
            if (relayed is null && tools.settled(name) !is null && output.picture.isNull && output.value.type == Json.Type.object
                && output.value["operation"].type == Json.Type.int_ && output.value["status"] == Json("pending"))
                queued = Queued(name, output.value["operation"].get!long);
            auto result = Json(["content": content(output)]);
            if (record !is null) record(caller, toolLog(name, args));
            return result;
        }
        catch (Exception e)
        {
            if (cast(HeadcountError) e is null && crashed !is null) crashed(caller, name, e);
            if (record !is null) record(caller, toolLog(name, args, e.msg, true));
            // Whoever called through a kit has seen one line about these arguments, and now needs the rest.
            if (meant.viaKit && cast(BadArguments) e !is null) return refusal(e.msg ~ "\n\n" ~ explained(calledAs ~ " " ~ action, *tools.find(name)));
            return refusal(e.msg);
        }
    }

    private static Json answer(const Queued queued, Json result)
    {
        return queued.id.type == Json.Type.undefined ? result : Json(["jsonrpc": Json("2.0"), "id": cast() queued.id, "result": result]);
    }

    /**
     * The answer to a call whose work the host has done since; null while it has not. Once the wait is over
     * the caller keeps the answer it has, which names the operation to read later, so nothing is asked twice.
     */
    Nullable!Json settled(ref Caller caller, Queued queued)
    {
        import headcount.company.types : HeadcountError;

        if (queued.unfinished)
        {
            // An unfinished call ends here, with its output or with why it has none.
            try
            {
                auto done = queued.waiting.poll();
                return done.isNull ? Nullable!Json.init : Nullable!Json(answer(queued, Json(["content": content(done.get)])));
            }
            catch (Exception e)
            {
                if (cast(HeadcountError) e is null && crashed !is null) crashed(caller, queued.tool, e);
                return Nullable!Json(answer(queued, refusal(e.msg)));
            }
        }
        try
        {
            auto done = tools.settled(queued.tool)(caller, queued.operation);
            return done.isNull ? Nullable!Json.init : Nullable!Json(answer(queued, Json(["content": content(Output(done.get))])));
        }
        catch (Exception e)
        {
            // A refusal is the answer. Anything else that keeps it from being read leaves the caller with the operation.
            return cast(HeadcountError) e is null ? Nullable!Json.init : Nullable!Json(answer(queued, refusal(e.msg)));
        }
    }

    /**
     * Answer one message, waiting a short while for work its tool queued for the host. `within` runs each
     * part where the company may be used, with the caller; between the parts the calling thread sleeps and
     * holds nothing. An unfinished call may need longer than one answer may take: then the caller is told to
     * make the same call again, which goes on waiting where this one stopped.
     */
    Nullable!Json handleWaiting(Json message, scope void delegate(scope void delegate(ref Caller)) within, Duration wait = SETTLE_WITHIN, Duration every = SETTLE_EVERY)
    {
        import core.thread : Thread;
        import std.algorithm : min;

        Nullable!Json reply;
        Queued queued;
        within((ref Caller caller) { reply = handle(caller, message, queued); });
        if (!queued.operation && !queued.unfinished) return reply;
        const started = MonoTime.currTime;
        const until = queued.unfinished ? min(queued.deadline, started + wait) : started + wait;
        while (MonoTime.currTime < until)
        {
            Thread.sleep(every);
            if (queued.unfinished && MonoTime.currTime >= queued.deadline) break;
            Nullable!Json done;
            within((ref Caller caller) {
                done = settled(caller, queued);
                if (!done.isNull && queued.unfinished) drop(queued.waiting);
            });
            if (!done.isNull) return done;
        }
        if (!queued.unfinished) return reply;
        const now = MonoTime.currTime;
        if (now >= queued.deadline)
        {
            within((ref Caller caller) { drop(queued.waiting); });
            return Nullable!Json(answer(queued, refusal(WAITED_TOO_LONG)));
        }
        within((ref Caller caller) { paused[queued.key] = Paused(queued.waiting, queued.deadline, min(queued.deadline, now + 30.seconds)); });
        return reply;
    }

    /// Call one tool for a caller and give its text. A refusal is thrown.
    string text(ref Caller caller, string name, Json args) => tools.call(caller, name, args).text;

    private static Json failure(Json id, int code, string message)
    {
        return Json(["jsonrpc": Json("2.0"), "id": id, "error": Json(["code": Json(code), "message": Json(message)])]);
    }

    /**
     * Answer one message. Null for a notification, which has no answer.
     */
    Nullable!Json handle(ref Caller caller, Json message)
    {
        import headcount.company.types : UNSERVED;

        Queued queued;
        auto reply = handle(caller, message, queued);
        if (!queued.unfinished) return reply;
        drop(queued.waiting);
        return Nullable!Json(answer(queued, refusal(UNSERVED)));
    }

    /// ditto, and say when the tool it called queued work.
    Nullable!Json handle(ref Caller caller, Json message, out Queued queued)
    {
        if (message.type != Json.Type.object || message["method"].type != Json.Type.string)
            return Nullable!Json(failure(Json(null), -32600, "Invalid request"));
        const method = message["method"].get!string;
        const id = message["id"];
        if (id.type == Json.Type.undefined) return Nullable!Json.init;
        Json answer(Json result) => Json(["jsonrpc": Json("2.0"), "id": id, "result": result]);
        const params = message["params"];

        switch (method)
        {
        case "initialize":
            const asked = params.type == Json.Type.object && params["protocolVersion"].type == Json.Type.string ? params["protocolVersion"].get!string : MCP_VERSION;
            return Nullable!Json(answer(Json(["protocolVersion": Json(asked), "capabilities": Json(["tools": Json.emptyObject]),
                "serverInfo": Json(["name": Json("harness"), "version": Json("1.0.0")]), "instructions": Json(INTRODUCTION)])));
        case "ping":
            return Nullable!Json(answer(Json.emptyObject));
        case "tools/list":
            // Claude's client would otherwise show an agent the names alone, to be looked up before the first use of each.
            auto listed = offered(caller).map!(t => Json(["name": Json(t.name), "description": Json(t.description), "inputSchema": t.schema,
                "_meta": Json(["anthropic/alwaysLoad": Json(true)])])).array;
            if (looksUp(caller)) listed ~= lookup();
            return Nullable!Json(answer(Json(["tools": Json(listed)])));
        case "tools/call":
            if (params.type != Json.Type.object || params["name"].type != Json.Type.string) return Nullable!Json(failure(id, -32602, "A tool call names its tool"));
            auto result = call(caller, params["name"].get!string, params["arguments"], queued);
            queued.id = id;
            return Nullable!Json(answer(result));
        default:
            return Nullable!Json(failure(id, -32601, "Method not found: " ~ method));
        }
    }
}

unittest
{
    import std.algorithm : canFind, startsWith;

    import vibe.data.json : parseJsonString;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.company.types : StaffKind;
    import headcount.tools : allTools, Picture;

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, manager: "manu")).id;
    auto server = new McpServer(allTools());
    string[] logged;
    server.record = (ref Caller c, string line) { logged ~= line; };
    auto agent = Caller(company, ada), person = Caller(company, manu);
    Json ask(ref Caller c, string method, Json params = Json.undefined, long id = 1)
    {
        auto m = Json(["jsonrpc": Json("2.0"), "id": Json(id), "method": Json(method)]);
        if (params.type != Json.Type.undefined) m["params"] = params;
        return server.handle(c, m).get;
    }

    // A client is answered in the version it speaks; a notification has no answer.
    auto hello = ask(agent, "initialize", Json(["protocolVersion": Json("2025-11-25")]));
    assert(hello["id"] == 1 && hello["result"]["protocolVersion"] == "2025-11-25" && hello["result"]["serverInfo"]["name"] == "harness");
    assert(server.handle(agent, Json(["jsonrpc": Json("2.0"), "method": Json("notifications/initialized")])).isNull);
    assert(ask(agent, "no/such")["error"]["code"] == -32601);

    // Each tool offered comes with its schema, and is marked to be shown from the start.
    const forAgent = ask(agent, "tools/list")["result"]["tools"], forPerson = ask(person, "tools/list")["result"]["tools"];
    assert(forAgent.length == forPerson.length && forAgent[0]["name"] == "whoami" && forAgent[0]["inputSchema"]["type"] == "object" && forAgent[0]["_meta"]["anthropic/alwaysLoad"] == true);
    assert(hello["result"]["instructions"].get!string.length <= 512);

    // A call gives the tool's text, and a refusal is a result the model can read.
    auto who = ask(agent, "tools/call", Json(["name": Json("whoami"), "arguments": Json.emptyObject]))["result"];
    assert(who["content"][0]["type"] == "text" && who["content"][0]["text"].get!string.canFind("ada") && who["isError"].type == Json.Type.undefined);
    auto refused = ask(agent, "tools/call", Json(["name": Json("staff_delete"), "arguments": Json(["handle": Json("manu")])]))["result"];
    assert(refused["isError"] == true && refused["content"][0]["text"] == "Only a human can delete a worker.");
    assert(logged == [`TOOL whoami {}`, `TOOL staff_delete {"handle":"manu"} → ERROR Only a human can delete a worker.`]);
    // An action is logged as the tool it stands for. One called wrongly is explained; one that is none at all is logged without what it carried.
    logged = null;
    Json took(string name, string args) => ask(agent, "tools/call", Json(["name": Json(name), "arguments": parseJsonString(args)]))["result"];
    assert(took("staff", `{"action":"list"}`)["content"][0]["text"].get!string.canFind("ada"));
    const wrong = took("notices", `{"action":"subscribe","args":{"target":"T-1"}}`);
    assert(wrong["isError"] == true && wrong["content"][0]["text"].get!string.canFind("subscribe: target_type: ") && wrong["content"][0]["text"].get!string.canFind("\n\nnotices subscribe(target_type"));
    assert(took("notices", `{"action":"shout","args":{"message":"secret"}}`)["isError"] == true);
    assert(took("notices", `{"action":"help","args":{"action":"broadcast"}}`)["content"][0]["text"].get!string.canFind("- message"));
    assert(logged.length == 4 && logged[0] == "TOOL staff_list {}" && logged[1].startsWith("TOOL subscribe ") && logged[2].startsWith("TOOL notices shout → ERROR") && !logged[2].canFind("secret")
        && logged[3] == `TOOL notices help {"action":"broadcast"}`);
    assert(toolLog("broadcast_notice", Json(["message": Json("secret")]), "secret", true) == "TOOL broadcast_notice → ERROR");

    // A Gemini session asks for the schemas it needs; no other caller is offered the lookup.
    import headcount.company.types : SessionId;
    import headcount.db : now;

    const gemini = SessionId(company.db.insert("INSERT INTO sessions (staff_id,status,runtime,home_dir,created_at,updated_at) VALUES (?,'running','gemini','',?,?)", ada, now(), now()));
    auto viaGemini = Caller(company, ada, gemini);
    const forGemini = ask(viaGemini, "tools/list")["result"]["tools"];
    assert(forGemini.length == forAgent.length + 1 && forGemini[forGemini.length - 1]["name"] == TOOL_SCHEMA_LOOKUP);
    Json looked(ref Caller c, Json names) => ask(c, "tools/call", Json(["name": Json(TOOL_SCHEMA_LOOKUP), "arguments": Json(["tools": names])]))["result"];
    auto found = parseJsonString(looked(viaGemini, Json([Json("whoami"), Json("whoami"), Json("staff_hire_no_such"), Json(TOOL_SCHEMA_LOOKUP)]))["content"][0]["text"].get!string);
    assert(found.length == 3 && found[0]["name"] == "whoami" && found[0]["inputSchema"]["type"] == "object" && found[0]["description"].get!string.length > 0);
    assert(found[1]["error"] == "Tool is not available on this bridge" && found[2]["inputSchema"]["required"][0] == "tools");
    assert(looked(viaGemini, Json.emptyArray)["isError"] == true);

    // An image goes after the line that says what it is.
    auto shown = McpServer.content(Output(Picture("A chart.", "image/png", [1, 2, 3])));
    assert(shown.length == 2 && shown[0]["text"] == "A chart." && shown[1]["type"] == "image" && shown[1]["data"] == "AQID" && shown[1]["mimeType"] == "image/png");
}

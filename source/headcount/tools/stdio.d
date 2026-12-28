/**
 * The tools as a server of their own, spoken to on standard input and output.
 *
 * A backend whose client starts its tool servers as commands is given this one. It opens the company's
 * database itself and acts as one session's agent: the host gave that session a token when it first ran, and
 * the command is handed the session and the token in its environment. A person may also attach an agent of
 * their own, which then acts as that person.
 *
 * Standard output is the protocol's: one message a line, and nothing else may be written there.
 */
module headcount.tools.stdio;

import std.conv : to;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.company : Company;
import headcount.company.types;
import headcount.tools : Caller;
import headcount.tools.mcp : McpServer;

/**
 * Who a tool server acts as, from its environment. A session's server presents the session and the token the
 * host issued for it. Without a session it acts as `person`, when one is given. The company named in the
 * environment must be the one that was opened.
 */
Caller identify(Company company, const string[string] env, Nullable!StaffId person = Nullable!StaffId.init)
{
    import std.path : absolutePath, buildNormalizedPath;
    import std.uni : toLower;

    static string key(string home)
    {
        const root = buildNormalizedPath(absolutePath(home));
        version (Windows) return root.toLower;
        else return root;
    }

    auto context = company.db.context;
    if (context !is null && ((("HARNESS_COMPANY" in env) && env["HARNESS_COMPANY"] != context.id) || (("HARNESS_HOME" in env) && key(env["HARNESS_HOME"]) != key(context.home))))
        fail("Company context mismatch.");
    const session = env.get("HARNESS_SESSION", "");
    if (session.length)
    {
        long number;
        try number = session.to!long;
        catch (Exception) fail("Session token rejected.");
        const s = company.sessions.get(SessionId(number));
        const token = company.db.get("SELECT token FROM sessions WHERE id=?", s.id)["token"];
        if (token.type != Json.Type.string || !token.get!string.length || !sameSecret(token.get!string, env.get("HARNESS_TOKEN", ""))) fail("Session token rejected.");
        return Caller(company, s.staff_id, s.id);
    }
    if (person.isNull) fail("No identity for the tool server.");
    return Caller(company, person.get, SessionId.init);
}

// Whether two secrets are the same, taking as long to say no wherever they differ.
private bool sameSecret(string a, string b)
{
    if (a.length != b.length) return false;
    ubyte differing;
    foreach (i; 0 .. a.length) differing |= a[i] ^ b[i];
    return differing == 0;
}

/**
 * Answer one line of the protocol. Null when it has no answer: a notification, or a line that is not a
 * message at all.
 */
string answer(McpServer server, ref Caller caller, string line)
{
    import std.string : strip;

    if (!line.strip.length) return null;
    Json message;
    try message = parseJsonString(line);
    catch (Exception) return Json(["jsonrpc": Json("2.0"), "id": Json(null), "error": Json(["code": Json(-32700), "message": Json("Parse error")])]).toString;
    auto reply = server.handleWaiting(message, (scope void delegate(ref Caller) part) { part(caller); });
    return reply.isNull ? null : reply.get.toString;
}

/// Serve the tools on standard input and output until input ends.
void serveStdio(McpServer server, Caller caller)
{
    import std.file : append, mkdirRecurse;
    import std.path : buildPath;
    import std.stdio : stdin, stdout;
    import headcount.db : now;

    // What the agent calls goes in its session's log, beside what the host writes there.
    auto context = caller.company.db.context;
    if (caller.session && context !is null)
        server.record = (ref Caller c, string line) {
            try
            {
                mkdirRecurse(context.logsDir);
                append(buildPath(context.logsDir, "S-" ~ c.session.to!string ~ ".log"), "[" ~ now() ~ "] " ~ line ~ "\n");
            }
            catch (Exception) {}
        };
    // Only the host can reach another company, so a send to one is left for it to make.
    if (caller.session)
        server.relay = (ref Caller c, string name, Json args) {
            import std.process : environment;

            return c.company.peerChats.sends(name, args) ? c.company.peerChats.request(c.session, environment.get("HARNESS_TOKEN", ""), name, args) : null;
        };
    foreach (line; stdin.byLineCopy)
    {
        const reply = answer(server, caller, line);
        if (reply is null) continue;
        stdout.writeln(reply);
        stdout.flush();
    }
}

unittest
{
    import std.algorithm : canFind;
    import std.exception : collectExceptionMsg;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.db : now;
    import headcount.tools : allTools;

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, manager: "manu")).id;
    const session = SessionId(company.db.insert("INSERT INTO sessions (staff_id,status,token,created_at,updated_at) VALUES (?,'running','s3cret',?,?)", ada, now(), now()));

    // A session's server is the session's agent, on the session's token and no other.
    auto caller = identify(company, ["HARNESS_SESSION": session.to!string, "HARNESS_TOKEN": "s3cret"]);
    assert(caller.staff == ada && caller.session == session);
    assert(collectExceptionMsg(identify(company, ["HARNESS_SESSION": session.to!string, "HARNESS_TOKEN": "s3cres"])) == "Session token rejected.");
    assert(collectExceptionMsg(identify(company, ["HARNESS_SESSION": session.to!string])) == "Session token rejected.");
    assert(collectExceptionMsg(identify(company, ["HARNESS_SESSION": "x", "HARNESS_TOKEN": "s3cret"])) == "Session token rejected.");
    // Without a session it is the person it was started for, if any.
    assert(identify(company, null, Nullable!StaffId(manu)).staff == manu && !identify(company, null, Nullable!StaffId(manu)).session);
    assert(collectExceptionMsg(identify(company, null)) == "No identity for the tool server.");

    // One message a line: a call is answered, a notification is not, and what is not a message is said to be none.
    auto server = new McpServer(allTools());
    auto listed = parseJsonString(answer(server, caller, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`));
    assert(listed["id"] == 1 && listed["result"]["tools"].length > 10);
    const called = answer(server, caller, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"whoami","arguments":{}}}`);
    assert(parseJsonString(called)["result"]["content"][0]["text"].get!string.canFind("ada"));
    assert(answer(server, caller, `{"jsonrpc":"2.0","method":"notifications/initialized"}`) is null && answer(server, caller, "  ") is null);
    assert(parseJsonString(answer(server, caller, "{nonsense"))["error"]["code"] == -32700);
}

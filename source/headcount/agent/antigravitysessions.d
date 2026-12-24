/**
 * The sessions Antigravity's client holds.
 *
 * The client keeps them in files of its own that nothing else can read, so it is asked: `agy acp` is started,
 * lists its sessions, and tells a session's history over again as it does for an editor that opens it. None of
 * this gives a model anything to do, or changes what the client holds.
 */
module headcount.agent.antigravitysessions;

import core.time : Duration, MonoTime, seconds;
import std.algorithm : endsWith, map, sort;
import std.array : array;
import std.conv : to;

import vibe.data.json : Json, parseJsonString;

import headcount.agent : AgentBackend;
import headcount.agent.antigravityturn : agyCommand, Recorder;
import headcount.agent.client : Child, Heard, Inbox;
import headcount.agent.externals : External, sessionName, tidy;

/// How long a listing is waited for, and how long a history.
private enum LISTING = 15.seconds;
private enum TELLING = 60.seconds; /// ditto

/// The most pages of a listing that are read.
private enum PAGES = 50;

private string str(const Json j) => j.type == Json.Type.string ? j.get!string : null;
private Json at(const Json j, string key) => j.type == Json.Type.object ? cast() j[key] : Json.undefined;
private bool offered(const Json j) => j.type != Json.Type.undefined && j.type != Json.Type.null_ && !(j.type == Json.Type.bool_ && !j.get!bool);

// The client, started to be asked about its sessions: one thing at a time, all within the patience it was started with.
private struct Asking
{
    private Inbox inbox;
    private Child child;
    private MonoTime until;
    private long last;

    this(string[string] env, string cwd, string[] command, Duration patience)
    {
        import std.process : environment;

        import headcount.company.types : fail;

        if (!command.length) command = agyCommand(env.length ? env : environment.toAA);
        inbox = new Inbox;
        child = new Child(command ~ ["acp", "--disable-telemetry"], env, cwd, inbox);
        until = MonoTime.currTime + patience;
        scope (failure) close();
        const caps = at(ask("initialize", Json(["protocolVersion": Json(1), "clientCapabilities": Json.emptyObject,
            "clientInfo": Json(["name": Json("headcount-session-import"), "version": Json("1")])])), "agentCapabilities");
        const sessions = at(caps, "sessionCapabilities");
        // A session is only worth taking in when its copy can be told that it now works in Headcount.
        if (!offered(at(sessions, "list")) || !offered(at(sessions, "fork")) || !offered(at(caps, "loadSession"))
            || !offered(at(at(at(at(caps, "_meta"), "antigravity"), "systemPrompt"), "append")))
            fail("This Antigravity CLI cannot list and fork sessions with Headcount guidance. Update agy.");
    }

    // What the client answers a request with. `told` is given what it says of the session `about` meanwhile.
    Json ask(string method, Json params, string about = null, scope void delegate(Json update) told = null)
    {
        const id = ++last;
        write(Json(["id": Json(id), "method": Json(method), "params": params]));
        for (;;)
        {
            const left = until - MonoTime.currTime;
            if (left <= Duration.zero) throw new Exception("timed out");
            auto heard = inbox.take(left);
            if (heard.kind == Heard.Kind.gone) throw new Exception("the client exited");
            if (heard.kind != Heard.Kind.line) continue;
            Json m;
            try m = parseJsonString(heard.text);
            catch (Exception) continue;
            if (at(m, "method").type == Json.Type.string)
            {
                if (at(m, "id").type != Json.Type.undefined)
                    write(Json(["id": m["id"], "error": Json(["code": Json(-32601), "message": Json("Method not found: " ~ str(m["method"]))])]));
                else if (told !is null && str(m["method"]) == "session/update" && str(at(at(m, "params"), "sessionId")) == about) told(at(m["params"], "update"));
                continue;
            }
            if (at(m, "id").type != Json.Type.int_ || at(m, "id").get!long != id) continue;
            if (at(m, "error").type == Json.Type.object) throw new Exception(method ~ ": " ~ str(at(at(m, "error"), "message")));
            return at(m, "result");
        }
    }

    private void write(Json message)
    {
        message["jsonrpc"] = "2.0";
        child.write(message.toString);
    }

    void close()
    {
        if (child is null) return;
        inbox.close();
        child.kill();
        child.finish();
        child = null;
    }
}

// The client names a model and its thinking level apart where its catalogue has one name for the two.
private string modelName(string model, string level) => !model.length || !level.length || model.endsWith("-" ~ level) ? model : model ~ "-" ~ level;

private External describe(const Json row)
{
    import headcount.db : parseTime;

    const own = at(at(row, "_meta"), "antigravity");
    External x = {id: str(at(row, "sessionId")), title: tidy(str(at(row, "title")), 180), cwd: str(at(row, "cwd")), model: tidy(modelName(str(at(own, "model")), str(at(own, "thoughtLevel"))), 160)};
    const when = parseTime(str(at(row, "updatedAt")));
    if (!when.isNull) x.updated = when.get.toUnixTime!long * 1000;
    return x;
}

/**
 * The sessions the client holds for the sign-in `env` gives it, newest first; with `only`, that one if it is
 * there. Waits for the client: for a thread of its own.
 */
External[] antigravityExternals(string[string] env, string cwd, string only = null, string[] command = null)
{
    auto client = Asking(env, cwd, command, LISTING);
    scope (exit) client.close();
    External[] found;
    bool[string] have, cursors;
    string cursor;
    foreach (_; 0 .. PAGES)
    {
        const answer = client.ask("session/list", cursor.length ? Json(["cursor": Json(cursor)]) : Json.emptyObject);
        if (at(answer, "sessions").type == Json.Type.array)
            foreach (row; cast() at(answer, "sessions"))
            {
                auto x = describe(row);
                if (!sessionName(x.id) || x.id in have || (only.length && x.id != only)) continue;
                have[x.id] = true;
                found ~= x;
            }
        cursor = str(at(answer, "nextCursor"));
        if (!cursor.length || cursor in cursors || (only.length && found.length)) break;
        cursors[cursor] = true;
    }
    found.sort!((a, b) => a.updated > b.updated);
    return found;
}

/// The history of the session `id` and what it last ran on. The session is left as it is.
AgentBackend.Told antigravityHistory(string[string] env, string id, string[] command = null)
{
    import std.file : tempDir;

    auto client = Asking(env, tempDir, command, TELLING);
    scope (exit) client.close();
    AgentBackend.Told told;
    Recorder history;
    const opened = client.ask("session/load", Json(["sessionId": Json(id), "cwd": Json(tempDir), "mcpServers": Json.emptyArray]), id, (update) { history.update(update); });
    told.entries = history.drain().map!(t => t.json).array;
    string current(string key)
    {
        if (at(opened, "configOptions").type == Json.Type.array)
            foreach (o; cast() at(opened, "configOptions"))
                if (str(at(o, "id")) == key || str(at(o, "category")) == key) return str(at(o, "currentValue"));
        return null;
    }

    told.model = tidy(modelName(current("model"), current("thought_level")), 160);
    return told;
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import std.process : execute, thisProcessID;

    // A row of a listing: the model with its thinking level in one name, as the catalogue has it.
    const row = describe(parseJsonString(`{"sessionId":"s-1","title":"Fix\nit","cwd":"D:\\code","updatedAt":"2026-12-23T08:43:14Z","_meta":{"antigravity":{"model":"gemini-4-neon","thoughtLevel":"high"}}}`));
    assert(row.id == "s-1" && row.title == "Fix it" && row.cwd == `D:\code` && row.model == "gemini-4-neon-high" && row.updated == 1_798_015_394_000);
    assert(modelName("gemini-4-neon-high", "high") == "gemini-4-neon-high" && modelName("orchestrator", null) == "orchestrator" && modelName(null, "high") is null);
    assert(describe(parseJsonString(`{"sessionId":"s-2","cwd":"D:\\code"}`)).updated == 0);

    try
    {
        if (execute(["node", "--version"]).status != 0) return;
    }
    catch (Exception) return;
    const dir = buildPath(tempDir, "headcount-antigravitysessions-" ~ thisProcessID.to!string);
    mkdirRecurse(dir);
    scope (exit) rmdirRecurse(dir);
    const script = buildPath(dir, "client.js");
    write(script, q"JS
const say = m => process.stdout.write(JSON.stringify(Object.assign({jsonrpc: '2.0'}, m)) + '\n');
const update = (sessionId, u) => say({method: 'session/update', params: {sessionId, update: u}});
const text = t => ({type: 'text', text: t});
const row = (sessionId, updatedAt) => ({sessionId, title: sessionId, cwd: process.cwd(), updatedAt});
require('readline').createInterface({input: process.stdin}).on('line', line => {
    const {id, method, params: p} = JSON.parse(line), kind = process.argv[2];
    if (method === undefined) return;
    switch (method) {
    case 'initialize': return say({id, result: {protocolVersion: 1, agentCapabilities: {loadSession: true, sessionCapabilities: kind === 'old' ? {list: {}} : {list: {}, fork: {}},
        _meta: {antigravity: {systemPrompt: {append: true}}}}}});
    case 'session/list': return say({id, result: p.cursor ? {sessions: [row('new', '2026-12-23T08:43:14Z'), row('old', '2026-12-20T08:43:14Z')], nextCursor: 'two'}
        : {sessions: [row('old', '2026-12-20T08:43:14Z'), row('not a name', '2026-12-20T08:43:14Z')], nextCursor: 'two'}});
    case 'session/load':
        if (p.sessionId.startsWith('gone')) return say({id, error: {code: -32002, message: 'Session not found'}});
        say({id: 900, method: 'fs/read_text_file', params: {}});
        update('another', {sessionUpdate: 'user_message_chunk', content: text('Not this.')});
        update(p.sessionId, {sessionUpdate: 'user_message_chunk', content: text('Fix ')});
        update(p.sessionId, {sessionUpdate: 'user_message_chunk', content: text(p.sessionId)});
        update(p.sessionId, {sessionUpdate: 'agent_thought_chunk', content: text('Hm.')});
        update(p.sessionId, {sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run_command', status: 'completed', rawInput: {CommandLine: 'dir'}, rawOutput: 'a.txt'});
        update(p.sessionId, {sessionUpdate: 'agent_message_chunk', content: text('Fixed.')});
        return say({id, result: {sessionId: p.sessionId, configOptions: [{id: 'model', category: 'model', currentValue: 'gemini-4-neon'}, {id: 'thinking', category: 'thought_level', currentValue: 'high'}]}});
    }
});
JS");
    string[] client(string kind) => ["node", script, kind];

    // Every page is read, each session once, newest first.
    const listed = antigravityExternals(null, dir, null, client("new"));
    assert(listed.map!(x => x.id).array == ["new", "old"] && listed[0].updated > listed[1].updated);
    assert(antigravityExternals(null, dir, "old", client("new")).map!(x => x.id).array == ["old"] && !antigravityExternals(null, dir, "none", client("new")).length);
    assert(collectExceptionMsg(antigravityExternals(null, dir, null, client("old"))) == "This Antigravity CLI cannot list and fork sessions with Headcount guidance. Update agy.");

    // A history is what the client tells of that session alone.
    const told = antigravityHistory(null, "s-1", client("new"));
    assert(told.model == "gemini-4-neon-high");
    assert(told.entries == [`{"role":"user","kind":"text","text":"Fix s-1"}`, `{"role":"assistant","kind":"call","id":"c1","name":"run_command","input":"{\"CommandLine\":\"dir\"}"}`,
        `{"role":"tool","kind":"result","id":"c1","name":"run_command","output":"a.txt"}`, `{"role":"assistant","kind":"text","text":"Fixed."}`]);
    assert(collectExceptionMsg(antigravityHistory(null, "gone", client("new"))) == "session/load: Session not found");

    // Against the machine's own client, when asked for: only how many it holds is said.
    import std.process : environment;

    if (environment.get("HEADCOUNT_LIVE_EXTERNALS", null).length)
    {
        import std.stdio : writefln;

        const held = antigravityExternals(environment.toAA, tempDir);
        writefln("antigravity: %s sessions; newest has title: %s, cwd: %s", held.length, held.length && held[0].title.length > 0, held.length && held[0].cwd.length > 0);
    }
}

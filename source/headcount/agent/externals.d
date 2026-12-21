/**
 * Sessions a vendor's client holds that Headcount did not start: the ones a person ran by hand, which can be
 * taken in and carried on by a worker.
 *
 * Each backend lists its own (`AgentBackend.externals`). What a listing says of a session comes from the
 * client's own files or its own answer, and is somebody's working notes: titles and folders are shown to the
 * person choosing and go nowhere else.
 */
module headcount.agent.externals;

import core.time : seconds;
import std.algorithm : canFind, filter, map, sort;
import std.array : array;
import std.conv : to;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.rawjson : Raw;

/// A session held by a client.
struct External
{
    string id;
    string title; /// what its client calls it, or how it began
    string cwd; /// the directory it was run in
    string model, effort; /// what it last ran on, where the client says
    long updated; /// when it was last written, in milliseconds since 1970; zero when unknown
    string file; /// its transcript, where the listing knows it
}

/// How much of each end of a transcript is read to describe it.
private enum GLANCE = 96 * 1024;

package(headcount) bool sessionName(string name)
{
    import std.ascii : isAlphaNum;

    return name.length > 0 && name.length <= 180 && !name.canFind!(c => !isAlphaNum(c) && c != '-' && c != '_');
}

/// One line of text of at most `max` characters, without control characters.
string tidy(string text, size_t max)
{
    import std.string : strip;
    import std.utf : byDchar;

    char[] clean;
    size_t n;
    foreach (dchar c; text.strip.byDchar)
    {
        if (n++ == max) break;
        if (c < 0x20 || c == 0x7f) clean ~= ' ';
        else
        {
            import std.utf : encode;

            char[4] buffer;
            clean ~= buffer[0 .. encode(buffer, c)];
        }
    }
    return (cast(string) clean).strip;
}

/**
 * What the two ends of a Claude Code transcript say of its session: where it ran, what it is called, and the
 * model it last ran on. `head` and `tail` are whole lines.
 */
External describeClaude(const string[] head, const string[] tail)
{
    External x;
    string named, summarised, began;
    foreach (line; head ~ tail)
    {
        auto e = Raw(line);
        if (!e.isObject) continue;
        if (!x.cwd.length && e["cwd"].isString) x.cwd = e["cwd"].str;
        const type = e["type"].isString ? e["type"].str : "";
        if (type == "custom-title" && e["customTitle"].isString) named = e["customTitle"].str;
        else if (type == "summary" && e["summary"].isString) summarised = e["summary"].str;
        else if (type == "assistant" && e["message"]["model"].isString) x.model = e["message"]["model"].str;
        else if (type == "user" && !began.length && !e["isMeta"].truthy && !e["isSidechain"].truthy)
        {
            auto content = e["message"]["content"];
            if (content.isString) began = content.str;
            else if (content.isArray)
                foreach (block; content.array)
                    if (block["type"].isString && block["type"].str == "text" && block["text"].isString)
                    {
                        began = block["text"].str;
                        break;
                    }
            // What a command or a tool put there is not how the person began.
            if (began.length && began[0] == '<') began = null;
        }
    }
    x.title = tidy(named.length ? named : summarised.length ? summarised : began, 180);
    return x;
}

// The whole lines among the first and the last `GLANCE` bytes of a file.
private void ends(string path, out string[] head, out string[] tail)
{
    import std.algorithm : min;
    import std.stdio : File;
    import std.string : indexOf, lastIndexOf, lineSplitter;

    auto f = File(path, "rb");
    const size = f.size;
    auto first = new ubyte[cast(size_t) min(size, GLANCE)];
    first = f.rawRead(first);
    auto text = cast(string) first;
    // A line cut short by the glance is not a line.
    if (size > GLANCE) text = text[0 .. text.lastIndexOf('\n') + 1];
    head = text.lineSplitter.map!(l => l.idup).array;
    if (size <= GLANCE) return;
    f.seek(size - GLANCE);
    auto last = new ubyte[GLANCE];
    last = f.rawRead(last);
    text = cast(string) last;
    text = text[text.indexOf('\n') + 1 .. $];
    tail = text.lineSplitter.map!(l => l.idup).array;
}

/**
 * The sessions Claude Code holds under a profile, newest first: every transcript in its project folders that
 * says where it ran. With `only`, that session alone.
 */
External[] claudeExternals(string profile, string only = null)
{
    import std.datetime.systime : SysTime;
    import std.file : dirEntries, exists, isDir, SpanMode, timeLastModified;
    import std.path : baseName, buildPath, stripExtension;

    External[] found;
    const projects = buildPath(profile, "projects");
    if (!projects.exists || !projects.isDir) return null;
    foreach (project; dirEntries(projects, SpanMode.shallow))
    {
        if (!project.isDir) continue;
        foreach (entry; dirEntries(project.name, "*.jsonl", SpanMode.shallow))
        {
            const id = entry.name.baseName.stripExtension;
            if (!sessionName(id) || (only.length && id != only)) continue;
            try
            {
                string[] head, tail;
                ends(entry.name, head, tail);
                auto x = describeClaude(head, tail);
                if (!x.cwd.length) continue;
                x.id = id;
                x.file = entry.name;
                x.updated = (timeLastModified(entry.name).toUTC - SysTime.fromUnixTime(0).toUTC).total!"msecs";
                found ~= x;
            }
            catch (Exception) {} // one that cannot be read is not offered
        }
    }
    found.sort!((a, b) => a.updated > b.updated);
    return found;
}

/// A thread as Codex lists it.
External describeCodex(const Json t)
{
    static string text(const Json j) => j.type == Json.Type.string ? j.get!string : null;
    External x;
    if (t.type != Json.Type.object) return x;
    x.id = text(t["id"]);
    x.title = tidy(text(t["name"]).length ? text(t["name"]) : text(t["preview"]), 180);
    x.cwd = text(t["cwd"]);
    x.model = text(t["model"]);
    x.effort = text(t["reasoningEffort"]);
    x.file = text(t["path"]);
    const at = t["updatedAt"];
    x.updated = at.type == Json.Type.int_ ? at.get!long * 1000 : at.type == Json.Type.float_ ? cast(long)(at.get!double * 1000) : 0;
    return x;
}

/// How long Codex is given to list its threads, from starting its client to the last page. A client just started can miss it once.
private enum LISTING_PATIENCE = 15.seconds;

/// How many threads a Codex listing reads at most, a page at a time. The client gives no more than a hundred a page.
private enum CODEX_PAGE = 100, CODEX_PAGES = 20;

/// Whether the archive folder of a Codex profile holds a file of the thread, whose first entry names it.
bool codexArchived(string profile, string thread)
{
    import std.algorithm : endsWith;
    import std.file : dirEntries, exists, isFile, read, SpanMode;
    import std.path : baseName, buildPath;
    import std.string : indexOf;

    const dir = buildPath(profile, "archived_sessions");
    if (!dir.exists) return false;
    foreach (f; dirEntries(dir, SpanMode.depth))
    {
        const name = baseName(f.name);
        if (!f.isFile || (!name.endsWith("-" ~ thread ~ ".jsonl") && name != thread ~ ".jsonl")) continue;
        try
        {
            const head = cast(string) read(f.name, 65_536);
            const end = head.indexOf('\n');
            auto first = Raw.parse(end < 0 ? head : head[0 .. end]);
            if (first["type"].str == "session_meta" && first["payload"]["id"].str == thread) return true;
        }
        catch (Exception) {}
    }
    return false;
}

/**
 * A listing that failed, told by where and how it stopped. It holds the step, the kind of failure, the time
 * taken and how much had been read, and nothing of a session or of what the client said: it can be logged.
 */
final class ListingStopped : Exception
{
    this(string phase, string reason, long ms, size_t pages, size_t rows)
    {
        import std.conv : to;

        super("stopped at " ~ phase ~ " by " ~ reason ~ " after " ~ ms.to!string ~ " ms (" ~ pages.to!string ~ " pages, " ~ rows.to!string ~ " rows read)");
    }
}

/// How far a listing has got.
struct ListingProgress
{
    string phase = "start";
    size_t pages, rows;
}

/**
 * The threads a Codex client lists, newest first, asked a page at a time through `list`. With `only`, that
 * thread alone is asked for first. The answer is believed only when it is exactly that one thread with nothing
 * to follow: a client that does not know the filter answers with other threads or with more to come, one that
 * refuses it answers with an error, and an empty answer may only mean its index is behind its sessions. Then the
 * usual pages are read, as far as the one that holds the thread.
 */
External[] codexThreads(scope Json delegate(Json params) list, string only, ref ListingProgress progress)
{
    import headcount.agent.readings : CodexAsking;

    if (only.length)
    {
        progress.phase = "lookup";
        Json exact;
        try exact = list(Json(["limit": Json(2), "sortKey": Json("updated_at"), "archived": Json(false), "includedThreadIds": Json([Json(only)])]));
        catch (CodexAsking.Refused) {}
        if (exact.type == Json.Type.object && exact["data"].type == Json.Type.array && exact["data"].length == 1 && exact["nextCursor"].type == Json.Type.null_)
        {
            auto x = describeCodex(exact["data"][0]);
            if (x.id == only) return [x];
        }
    }
    External[] found;
    bool[string] have;
    string cursor;
    bool[string] cursors;
    foreach (page; 0 .. CODEX_PAGES)
    {
        import std.conv : to;

        progress.phase = "page " ~ (page + 1).to!string;
        auto params = Json(["limit": Json(CODEX_PAGE), "sortKey": Json("updated_at"), "archived": Json(false)]);
        if (cursor.length) params["cursor"] = Json(cursor);
        auto answer = list(params);
        progress.pages++;
        if (answer.type != Json.Type.object || answer["data"].type != Json.Type.array) break;
        foreach (t; answer["data"])
        {
            auto x = describeCodex(t);
            if (!sessionName(x.id) || x.id in have) continue;
            have[x.id] = true;
            found ~= x;
        }
        progress.rows = found.length;
        if (only.length && only in have) break;
        const next = answer["nextCursor"];
        if (next.type != Json.Type.string || !next.get!string.length || next.get!string in cursors) break;
        cursor = next.get!string;
        cursors[cursor] = true;
    }
    return only.length ? found.filter!(x => x.id == only).array : found;
}

/**
 * The unarchived threads Codex holds for the account `env` signs in as, newest first; with `only`, that thread
 * if it is there. It starts the client and waits for it: for a thread of its own. Throws `ListingStopped`.
 */
External[] codexExternals(string[string] env, string cwd, string profile, string only = null, string[] command = null)
{
    import core.time : MonoTime;
    import std.algorithm : canFind, startsWith;
    import headcount.agent.readings : CodexAsking;

    const began = MonoTime.currTime;
    ListingProgress progress;
    try
    {
        progress.phase = "initialize";
        auto asking = CodexAsking(env, cwd, profile, command, LISTING_PATIENCE);
        scope (exit) asking.close();
        return codexThreads((Json params) => asking.ask("thread/list", params), only, progress);
    }
    catch (Exception e)
    {
        const reason = e.msg == "timed out" ? "deadline" : e.msg.startsWith("the client exited") ? "exit" : "error";
        throw new ListingStopped(progress.phase, reason, (MonoTime.currTime - began).total!"msecs", progress.pages, progress.rows);
    }
}

unittest
{
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;

    // A Claude transcript says where it ran, how it began and what it ran on; a title given to it comes first.
    const user = `{"type":"user","uuid":"u1","cwd":"C:\\work\\site","sessionId":"abc","message":{"role":"user","content":"Fix the\nlogin page"}}`;
    const command = `{"type":"user","uuid":"u0","cwd":"C:\\work\\site","message":{"role":"user","content":"<command-name>/clear</command-name>"}}`;
    const reply = `{"type":"assistant","uuid":"a1","message":{"model":"claude-opus-5-5","content":[{"type":"text","text":"Done"}]}}`;
    auto plain = describeClaude([command, user, reply], null);
    assert(plain.cwd == `C:\work\site` && plain.title == "Fix the login page" && plain.model == "claude-opus-5-5");
    assert(describeClaude([user], [`{"type":"custom-title","customTitle":"Login work"}`]).title == "Login work");
    assert(describeClaude([`{"type":"summary","summary":"Earlier"}`, user], null).title == "Earlier" && tidy("  a\tb  ", 2) == "a");

    // Its sessions are the transcripts in its project folders, newest first; what does not say where it ran is not one.
    const root = buildPath(tempDir, "headcount-externals-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) rmdirRecurse(root);
    const project = buildPath(root, "projects", "C--work-site");
    mkdirRecurse(project);
    write(buildPath(project, "abc.jsonl"), user ~ "\n" ~ reply ~ "\n");
    write(buildPath(project, "empty.jsonl"), `{"type":"summary","summary":"Nothing"}` ~ "\n");
    write(buildPath(project, "not a session.jsonl"), user ~ "\n");
    auto listed = claudeExternals(root);
    assert(listed.length == 1 && listed[0].id == "abc" && listed[0].title == "Fix the login page" && listed[0].updated > 0 && listed[0].file.exists);
    assert(claudeExternals(root, "other").length == 0 && claudeExternals(buildPath(root, "nowhere")).length == 0);
    // A long transcript is described from its two ends.
    string big = user ~ "\n";
    foreach (i; 0 .. 4000) big ~= `{"type":"assistant","uuid":"x` ~ i.to!string ~ `","message":{"model":"claude-sonnet-5-5","content":[{"type":"text","text":"line of some length to fill the file"}]}}` ~ "\n";
    big ~= `{"type":"custom-title","customTitle":"Renamed"}` ~ "\n";
    write(buildPath(project, "big.jsonl"), big);
    auto both = claudeExternals(root, "big");
    assert(both.length == 1 && both[0].title == "Renamed" && both[0].cwd == `C:\work\site` && both[0].model == "claude-sonnet-5-5");

    // A Codex thread, as its client lists it.
    import vibe.data.json : parseJsonString;

    auto thread = describeCodex(parseJsonString(`{"id":"019-t","preview":"Port the store","cwd":"D:\\code","model":"gpt-6.3-astra","reasoningEffort":"high","updatedAt":1766390400,"path":"D:\\r.jsonl"}`));
    assert(thread.id == "019-t" && thread.title == "Port the store" && thread.cwd == `D:\code` && thread.effort == "high" && thread.updated == 1_766_390_400_000 && thread.file == `D:\r.jsonl`);

    // One thread asked for by name: believed only when the client answers with exactly it and nothing to follow.
    import headcount.agent.readings : CodexAsking;

    Json[] asked;
    Json row(string id) => Json(["id": Json(id), "preview": Json("Work"), "cwd": Json(`D:\code`)]);
    ListingProgress progress;
    auto one = codexThreads((Json p) { asked ~= p; return Json(["data": Json([row("019-a")]), "nextCursor": Json(null)]); }, "019-a", progress);
    assert(one.length == 1 && one[0].id == "019-a" && asked.length == 1 && asked[0]["includedThreadIds"] == Json([Json("019-a")]) && asked[0]["limit"] == 2);
    // A client that ignores the filter, refuses it, or says nothing: the pages are read, as far as the one that holds the thread.
    foreach (kind; ["ignores", "refuses", "empty", "more"])
    {
        asked = null;
        progress = ListingProgress.init;
        auto found = codexThreads((Json p) {
            asked ~= p;
            if (p["includedThreadIds"].type != Json.Type.undefined)
            {
                if (kind == "refuses") throw new CodexAsking.Refused("thread/list: unknown field");
                if (kind == "empty") return Json(["data": Json.emptyArray, "nextCursor": Json(null)]);
                if (kind == "more") return Json(["data": Json([row("019-a")]), "nextCursor": Json("x")]);
                return Json(["data": Json([row("019-z")]), "nextCursor": Json(null)]);
            }
            return p["cursor"].type == Json.Type.undefined ? Json(["data": Json([row("019-z")]), "nextCursor": Json("c1")])
                : Json(["data": Json([row("019-a")]), "nextCursor": Json("c2")]);
        }, "019-a", progress);
        assert(found.length == 1 && found[0].id == "019-a" && asked.length == 3 && progress.pages == 2 && progress.phase == "page 2", kind);
    }
    // A thread that is not listed is not made up from other rows; a failure that is not a refusal is not hidden.
    assert(!codexThreads((Json p) => Json(["data": Json([row("019-z")]), "nextCursor": Json(null)]), "019-a", progress).length);
    import std.exception : collectExceptionMsg;

    assert(collectExceptionMsg(codexThreads(delegate Json(Json p) { throw new Exception("timed out"); }, "019-a", progress)) == "timed out");
    assert(new ListingStopped("page 2", "deadline", 15_004, 1, 100).msg == "stopped at page 2 by deadline after 15004 ms (1 pages, 100 rows read)");

    // Against the machine's own clients, when asked for: only how many each holds is said.
    import std.process : environment;

    if (environment.get("HEADCOUNT_LIVE_EXTERNALS", null).length)
    {
        import std.stdio : writefln;
        import headcount.agent : agentBackend;

        auto claude = claudeExternals(agentBackend("claude").defaultProfileDir());
        writefln("claude: %s sessions; newest has title: %s, cwd: %s, model: %s", claude.length, claude.length && claude[0].title.length > 0, claude.length && claude[0].cwd.length > 0,
            claude.length ? claude[0].model : "");
        auto codex = codexExternals(environment.toAA, tempDir, null);
        writefln("codex: %s threads; newest has title: %s, cwd: %s, file: %s, model: %s", codex.length, codex.length && codex[0].title.length > 0, codex.length && codex[0].cwd.length > 0,
            codex.length && codex[0].file.length > 0, codex.length ? codex[0].model : "");
    }
}

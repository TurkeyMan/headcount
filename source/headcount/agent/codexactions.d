/**
 * The actions Codex takes inside another tool call.
 *
 * Codex can run several tools from one `exec` script. Its rollout keeps the script as the exec call's input and
 * records each action the script ran as an event of its own when the action finishes. A record shows each of
 * these after the exec call, as a call and its result, named as Codex names the same tool when it is called
 * directly. They are for showing only: they are not items of the model's history and are never handed back to Codex.
 */
module headcount.agent.codexactions;

import std.algorithm : canFind;
import std.array : join, split;
import std.conv : to;
import std.string : endsWith, startsWith;

import headcount.agent.record : asText, Turnlet;
import headcount.rawjson : Kind, quoted, Raw;

/// Whether a rollout line records an action that finished and that the rollout does not also hold as an item of the history.
bool isNestedAction(Raw e)
{
    // Finished items that repeat what the rollout already holds as response items.
    static immutable mirrored = ["UserMessage", "AgentMessage", "Reasoning", "ContextCompaction"];
    if (e["type"].str != "event_msg" || e["payload"]["type"].str != "item_completed") return false;
    const kind = e["payload"]["item"]["type"];
    return kind.isString && !mirrored.canFind(kind.str);
}

private bool given(Raw v) => v.kind != Kind.none && v.kind != Kind.null_;

// A value as JavaScript's String() gives it, for the plain values that turn up here.
private string plain(Raw v, string otherwise = "") => v.isString ? v.str : given(v) ? v.text : otherwise;

// A value as the text of an argument: a string as it is, anything else as its JSON.
private string json(Raw v) => v.isString ? v.str : given(v) ? v.text : "{}";

// A shell command as one string: the script a shell was asked to run, or the words of the command.
private string commandText(Raw command)
{
    import std.uni : toLower;

    if (command.isString) return command.str;
    if (!command.isArray) return "";
    string[] words;
    foreach (w; command.elements) words ~= plain(w);
    foreach (i, w; words)
        if (i > 0 && ["-c", "-lc", "-command", "/c"].canFind(w.toLower)) return i + 2 == words.length ? words[i + 1] : words.join(" ");
    return words.join(" ");
}

// A file change as the patch `apply_patch` would have been given for it.
private string patchText(Raw changes)
{
    static string body(Raw text) => plain(text).endsWith("\n") ? plain(text)[0 .. $ - 1] : plain(text);
    string[] lines = ["*** Begin Patch"];
    foreach (path, c; changes.members)
    {
        const type = c["type"].str;
        if (type == "add")
        {
            lines ~= "*** Add File: " ~ path;
            foreach (line; body(c["content"]).split("\n")) lines ~= "+" ~ line;
        }
        else if (type == "delete") lines ~= "*** Delete File: " ~ path;
        else
        {
            lines ~= "*** Update File: " ~ path;
            if (c["move_path"].truthy) lines ~= "*** Move to: " ~ plain(c["move_path"]);
            lines ~= body(c["unified_diff"]);
        }
    }
    return (lines ~ "*** End Patch").join("\n");
}

// A folder given as a file: address, as its path.
private string folder(string cwd)
{
    import std.uri : decodeComponent;

    if (!cwd.startsWith("file:")) return cwd;
    try
    {
        auto path = decodeComponent(cwd["file:".length .. $]);
        if (path.startsWith("//")) path = path[2 .. $]; // no host is named for a local folder
        version (Windows)
        {
            import std.array : replace;

            if (path.length > 2 && path[0] == '/' && path[2] == ':') path = path[1 .. $];
            return path.replace("/", "\\");
        }
        else return path;
    }
    catch (Exception) return cwd;
}

// The item without what names it and what came of it: what it was asked to do.
private string asked(Raw item)
{
    string[] kept;
    foreach (key, value; item.members)
        if (!["type", "id", "kind", "status", "result", "results", "error"].canFind(key)) kept ~= quoted(key) ~ ":" ~ value.text;
    return "{" ~ kept.join(",") ~ "}";
}

private string lines(Raw[] parts...)
{
    string[] said;
    foreach (p; parts)
        if (p.truthy) said ~= plain(p);
    return said.join("\n");
}

/// A finished action as a call and its result. The result ends in `[error]` when the action failed.
Turnlet[] nestedTurnlets(Raw item)
{
    const id = plain(item["id"]), status = item["status"];
    string name, input, output;
    bool failed = status.str == "failed" || given(item["error"]);
    switch (item["type"].str)
    {
    case "McpToolCall":
        const r = item["result"];
        name = plain(item["server"], "mcp") ~ "." ~ plain(item["tool"], "tool");
        input = json(item["arguments"]);
        output = given(r) ? asText(given(r["content"]) ? r["content"] : r) : "";
        failed = failed || status.str != "completed" || r["isError"].truthy || r["is_error"].truthy;
        break;
    case "CommandExecution":
        const cwd = item["cwd"].isString ? folder(item["cwd"].str) : plain(item["cwd"]);
        const code = item["exit_code"];
        name = "exec_command";
        input = `{"cmd":` ~ quoted(commandText(item["command"])) ~ (cwd.length ? `,"workdir":` ~ quoted(cwd) : "") ~ "}";
        output = (given(code) ? "Process exited with code " ~ plain(code) ~ "\n" : "") ~ "Output:\n"
            ~ (given(item["aggregated_output"]) ? plain(item["aggregated_output"]) : lines(item["stdout"], item["stderr"]));
        failed = failed || status.str != "completed" || (given(code) && code.number != 0);
        break;
    case "FileChange":
        name = "apply_patch";
        input = patchText(item["changes"]);
        output = lines(item["stdout"], item["stderr"]);
        if (!output.length && status.str == "completed") output = "Done.";
        failed = failed || (given(status) && status.str != "completed");
        break;
    case "WebSearch", "Extension":
        if (item["type"].str == "WebSearch" || item["kind"].str == "web.search")
        {
            name = "web_search";
            input = given(item["action"]) ? json(item["action"]) : `{"type":"search"` ~ (item["query"].exists ? `,"query":` ~ item["query"].text : "") ~ "}";
            string[] found;
            foreach (r; item["results"].elements) found ~= lines(r["title"], r["url"], r["snippet"]);
            output = found.join("\n\n");
            break;
        }
        name = plain(item["kind"], "extension");
        input = asked(item);
        output = given(item["results"]) ? json(item["results"]) : given(item["result"]) ? json(item["result"]) : "";
        break;
    default:
        name = "codex." ~ plain(item["type"]);
        input = asked(item);
        output = given(item["result"]) ? json(item["result"]) : "";
    }
    const error = item["error"];
    if (failed && given(error) && !output.length) output = error.isString ? error.str : given(error["message"]) ? plain(error["message"]) : error.text;
    return [Turnlet.call(id, name, input), Turnlet.result(id, name, failed ? output ~ (output.length ? "\n" : "") ~ "[error]" : output)];
}

unittest
{
    Raw done(string item) => Raw.parse(`{"type":"event_msg","payload":{"type":"item_completed","item":` ~ item ~ `}}`);
    Turnlet[] of(string item) => nestedTurnlets(Raw.parse(item));

    // What the rollout also holds as an item of the history is not an action; nor is any other event.
    assert(isNestedAction(done(`{"type":"McpToolCall","id":"a"}`)) && !isNestedAction(done(`{"type":"AgentMessage","id":"a"}`))
        && !isNestedAction(Raw.parse(`{"type":"event_msg","payload":{"type":"token_count"}}`)) && !isNestedAction(Raw.parse(`{"type":"response_item","payload":{}}`)));

    // A tool of a tool server, by the server's name and the tool's.
    auto t = of(`{"type":"McpToolCall","id":"c1","server":"harness","tool":"conv_post","status":"completed","arguments":{"conversation":"C-1"},"result":{"content":[{"type":"text","text":"Posted"}]}}`);
    assert(t == [Turnlet.call("c1", "harness.conv_post", `{"conversation":"C-1"}`), Turnlet.result("c1", "harness.conv_post", "Posted")]);
    t = of(`{"type":"McpToolCall","id":"c2","server":"harness","tool":"conv_post","status":"completed","arguments":{},"result":{"content":[{"type":"text","text":"No such conversation"}],"isError":true}}`);
    assert(t[1].content == "No such conversation\n[error]");
    assert(of(`{"type":"McpToolCall","id":"c3","status":"failed","error":{"message":"timed out"}}`)[1] == Turnlet.result("c3", "mcp.tool", "timed out\n[error]"));

    // A command, as the script its shell was given, with how it ended.
    t = of(`{"type":"CommandExecution","id":"c4","command":["bash","-lc","ls -la"],"cwd":"/work","status":"completed","exit_code":0,"aggregated_output":"a\nb"}`);
    assert(t == [Turnlet.call("c4", "exec_command", `{"cmd":"ls -la","workdir":"/work"}`), Turnlet.result("c4", "exec_command", "Process exited with code 0\nOutput:\na\nb")]);
    t = of(`{"type":"CommandExecution","id":"c5","command":["git","status"],"status":"completed","exit_code":1,"stdout":"x","stderr":"y"}`);
    assert(t[0].content == `{"cmd":"git status"}` && t[1].content == "Process exited with code 1\nOutput:\nx\ny\n[error]");

    // A change to files, as the patch that makes it.
    t = of(`{"type":"FileChange","id":"c6","status":"completed","changes":{"a.txt":{"type":"add","content":"one\ntwo\n"},"b.txt":{"type":"delete"},"c.txt":{"type":"update","move_path":"d.txt","unified_diff":"@@\n-x\n+y\n"}}}`);
    assert(t[0] == Turnlet.call("c6", "apply_patch", "*** Begin Patch\n*** Add File: a.txt\n+one\n+two\n*** Delete File: b.txt\n*** Update File: c.txt\n*** Move to: d.txt\n@@\n-x\n+y\n*** End Patch")
        && t[1].content == "Done.");

    // A search, an extension and anything else.
    t = of(`{"type":"WebSearch","id":"c7","query":"d lang","results":[{"title":"D","url":"https://dlang.org","snippet":"A language"},{"title":"Tour"}]}`);
    assert(t == [Turnlet.call("c7", "web_search", `{"type":"search","query":"d lang"}`), Turnlet.result("c7", "web_search", "D\nhttps://dlang.org\nA language\n\nTour")]);
    t = of(`{"type":"Extension","id":"c8","kind":"image.make","status":"completed","prompt":"a cat","result":{"path":"cat.png"}}`);
    assert(t == [Turnlet.call("c8", "image.make", `{"prompt":"a cat"}`), Turnlet.result("c8", "image.make", `{"path":"cat.png"}`)]);
    assert(of(`{"type":"Plan","id":"c9","steps":[1]}`) == [Turnlet.call("c9", "codex.Plan", `{"steps":[1]}`), Turnlet.result("c9", "codex.Plan", "")]);
    version (Windows) assert(folder("file:///C:/work/my%20repo") == `C:\work\my repo`);
    else assert(folder("file:///work/my%20repo") == "/work/my repo");
}

/// GitHub as a forge.
module headcount.forge.github;

import core.time : Duration, msecs, seconds;
import std.regex : ctRegex, matchFirst;

import std.typecons : Nullable;

import headcount.forge : Forge, ForgeError, Numbered, PullHead, PullState;

final class GitHub : Forge
{
    override string id() const => "github";
    override string label() const => "GitHub";
    override string pullForm() const => "https://github.com/<owner>/<repo>/pull/<n>";

    override bool isPull(string url) const
    {
        return !url.matchFirst(ctRegex!`^https://github\.com/[A-Za-z0-9-]+/[\w.-]+/pull/[1-9]\d*$`).empty;
    }

    override Nullable!Numbered pull(string url) const
    {
        import std.conv : to;

        auto m = url.matchFirst(ctRegex!`^https://github\.com/([A-Za-z0-9-]+/[\w.-]+)/pull/([1-9]\d{0,9})$`);
        return m.empty ? Nullable!Numbered.init : Nullable!Numbered(Numbered(m[1].idup, m[2].to!long));
    }

    override Nullable!Numbered issue(string url) const
    {
        import std.conv : to;

        auto m = url.matchFirst(ctRegex!(`^https://github\.com/([A-Za-z0-9-]+/[\w.-]+)/issues/([1-9]\d{0,15})/?$`, "i"));
        return m.empty ? Nullable!Numbered.init : Nullable!Numbered(Numbered(m[1].idup, m[2].to!long));
    }

    override string pullLink(string repository, long number) const
    {
        import std.conv : to;

        return "https://github.com/" ~ repository ~ "/pull/" ~ number.to!string;
    }

    override string issueLink(string repository, long number) const
    {
        import std.conv : to;

        return "https://github.com/" ~ repository ~ "/issues/" ~ number.to!string;
    }

    override string repositoryName(string reference) const
    {
        import std.string : strip;
        import std.uni : toLower;

        enum host = "https://github.com/";
        auto name = reference.strip;
        if (name.length >= host.length && name[0 .. host.length].toLower == host) name = name[host.length .. $];
        while (name.length && name[$ - 1] == '/') name = name[0 .. $ - 1];
        return name;
    }

    override string[] pullsIn(string text) const
    {
        import std.algorithm : map;
        import std.array : array;
        import std.regex : matchAll;

        return text.matchAll(ctRegex!`https://github\.com/[A-Za-z0-9-]+/[\w.-]+/pull/[1-9]\d*`).map!(m => m.hit.idup).array;
    }

    /// Read through the `gh` client, as whoever is signed in to it where the server runs.
    override PullHead pullHead(string url)
    {
        if (!isPull(url)) throw new ForgeError(url ~ " is not a GitHub pull request URL");
        const run = execute(["gh", "pr", "view", url, "--json", "headRefOid,state"], 20.seconds);
        if (run.status != 0)
        {
            import std.string : lineSplitter, strip;

            string last;
            foreach (line; run.error.strip.lineSplitter) last = line;
            import std.conv : to;

            throw new ForgeError("gh pr view failed: " ~ (last.length ? last : "exit " ~ run.status.to!string));
        }
        return parseHead(run.output);
    }
}

// What `gh pr view --json headRefOid,state` printed, as a head and a state.
private PullHead parseHead(string printed)
{
    import vibe.data.json : Json, parseJsonString;

    Json data;
    try data = parseJsonString(printed);
    catch (Exception) throw new ForgeError("gh returned unreadable PR data");
    if (data.type != Json.Type.object || data["headRefOid"].type != Json.Type.string || data["state"].type != Json.Type.string
            || data["headRefOid"].get!string.matchFirst(ctRegex!`^(?:[a-f0-9]{40}|[a-f0-9]{64})$`).empty)
        throw new ForgeError("gh returned incomplete PR data");
    switch (data["state"].get!string)
    {
    case "OPEN": return PullHead(data["headRefOid"].get!string, PullState.open);
    case "CLOSED": return PullHead(data["headRefOid"].get!string, PullState.closed);
    case "MERGED": return PullHead(data["headRefOid"].get!string, PullState.merged);
    default: throw new ForgeError("gh returned incomplete PR data");
    }
}

private struct Ran
{
    int status;
    string output, error;
}

// Run a command with no prompts and no colour, and stop it when it takes longer than `limit`.
private Ran execute(string[] command, Duration limit)
{
    import core.thread : Thread;
    import std.algorithm : joiner;
    import std.array : array;
    import std.datetime.stopwatch : StopWatch;
    import headcount.process : Piped, Proc, Start;

    string[string] env = ["GH_PROMPT_DISABLED": "1", "NO_COLOR": "1"];
    try
    {
        auto pipes = Proc.start(command, Piped.stdout | Piped.stderr, Start(env: env));
        auto watch = StopWatch();
        watch.start();
        // The answer is a line of JSON, far smaller than a pipe holds, so it is read once the process has ended.
        for (;;)
        {
            int status;
            if (pipes.tryWait(status))
                return Ran(status, cast(string) pipes.stdout.byChunk(4096).joiner.array, cast(string) pipes.stderr.byChunk(4096).joiner.array);
            if (watch.peek > limit)
            {
                pipes.kill();
                pipes.wait();
                throw new ForgeError("gh could not run (ETIMEDOUT)");
            }
            Thread.sleep(20.msecs);
        }
    }
    catch (ForgeError e) throw e;
    catch (Exception e) throw new ForgeError("gh could not run (" ~ e.msg ~ ")");
}

unittest
{
    import std.exception : collectExceptionMsg;

    auto hub = new GitHub;
    assert(hub.pullsIn("See https://github.com/acme/store/pull/12, then https://github.com/acme/web/pull/3.") == ["https://github.com/acme/store/pull/12",
            "https://github.com/acme/web/pull/3"] && !hub.pullsIn("https://github.com/acme/store/issues/12").length);
    assert(hub.isPull("https://github.com/acme/store/pull/12") && !hub.isPull("https://github.com/acme/store/pull/0") && !hub.isPull("https://github.com/acme/store/issues/12")
            && !hub.isPull("http://github.com/acme/store/pull/12") && !hub.isPull("https://gitlab.com/acme/store/pull/12"));
    assert(hub.pull("https://github.com/Acme/store/pull/12").get == Numbered("Acme/store", 12) && hub.pull("https://github.com/acme/store/pull/12/files").isNull);
    assert(hub.issue("https://GitHub.com/acme/store/issues/7/").get == Numbered("acme/store", 7) && hub.issue("https://github.com/acme/store/pull/7").isNull);
    assert(hub.pullLink("acme/store", 3) == "https://github.com/acme/store/pull/3" && hub.issueLink("acme/store", 3) == "https://github.com/acme/store/issues/3");
    assert(hub.repositoryName(" HTTPS://github.com/acme/store// ") == "acme/store" && hub.repositoryName("acme/store") == "acme/store");
    const sha = "0123456789abcdef0123456789abcdef01234567";
    assert(parseHead(`{"headRefOid":"` ~ sha ~ `","state":"MERGED"}`) == PullHead(sha, PullState.merged));
    assert(collectExceptionMsg(parseHead("not json")) == "gh returned unreadable PR data" && collectExceptionMsg(parseHead(`{"headRefOid":"abc","state":"OPEN"}`)) == "gh returned incomplete PR data");
    assert(collectExceptionMsg(hub.pullHead("https://example.com/x")) == "https://example.com/x is not a GitHub pull request URL");
}

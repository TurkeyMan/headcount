/**
 * GitHub's API: a repository opened with a token.
 *
 * Everything GitHub answers is checked before it is believed: an ID is digits, a commit is forty hex
 * characters, a pull request belongs to the repository it was asked of. What does not fit is refused as an
 * unreadable answer; nothing of it is passed on.
 */
module headcount.forge.githubapi;

import core.time : Duration, seconds;
import std.algorithm : canFind, filter, map;
import std.array : array, join;
import std.conv : to;
import std.regex : ctRegex, matchFirst;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.forge : ForgeError;
import headcount.forge.http : Answer, Ask, Wire;
import headcount.forge.repository;

enum GITHUB_API = "https://api.github.com";
private enum WEB = "https://github.com";

private bool isId(string s) => !s.matchFirst(ctRegex!`^[1-9]\d{0,18}$`).empty;
private bool isRepositoryName(string s) => !s.matchFirst(ctRegex!`^[A-Za-z0-9-]+/[\w.-]+$`).empty && !s.matchFirst(ctRegex!`/\.{1,2}$`).length;
private bool isCommit(string s) => !s.matchFirst(ctRegex!`^[a-f0-9]{40}$`).empty;
private bool isNode(string s) => !s.matchFirst(ctRegex!`^[A-Za-z0-9_=-]{1,200}$`).empty;

/// Whether a text can name a branch here.
bool isRef(string s)
{
    return s.length >= 1 && s.length <= 200 && !s.canFind("..") && s[0] != '/' && s[$ - 1] != '/' && !s.matchFirst(ctRegex!`^[\w./-]+$`).empty;
}

private noreturn unreadable(string what = "GitHub returned an unreadable answer.")
{
    throw new ForgeError(what);
}

private string checked(alias ok)(string value)
{
    if (!ok(value)) unreadable();
    return value;
}

private string text(const Json j) => j.type == Json.Type.string ? j.get!string : null;
private Json at(const Json j, string key) => j.type == Json.Type.object ? cast() j[key] : Json.undefined;

// An ID as GitHub gives it: a whole number, or one as text.
private string idOf(const Json j)
{
    if (j.type == Json.Type.int_) return j.get!long.to!string;
    return j.type == Json.Type.string ? j.get!string : null;
}

/// How many entries of a feedback list are asked for at once, how many pages one reading takes over all lists, and how often the lists are read from their start.
enum FEEDBACK_PER_PAGE = 50, FEEDBACK_PAGES = 12, FEEDBACK_SWEEP_MS = 10 * 60_000;

/// How many times GitHub's other API is asked in one inventory of review threads. Past it the inventory is carried on next time.
enum THREAD_QUERIES = 40;

private bool isValidator(string s) => !s.matchFirst(ctRegex!`^(?:W/)?"[ -!#-~]{1,160}"$`).empty;

/// How much of a body and of a title is kept, in UTF-16 units, as GitHub counts them.
enum BODY_KEPT = 16_000, TITLE_KEPT = 1024;

// A text cut to a length counted in UTF-16 units, never through the middle of a character.
private string bounded(string s, size_t limit)
{
    import std.utf : codeLength, stride;

    size_t units, i;
    while (i < s.length)
    {
        const n = stride(s, i), u = n == 4 ? 2 : 1;
        if (units + u > limit) return s[0 .. i];
        units += u;
        i += n;
    }
    return s;
}

// A link into GitHub's own site, and nowhere else.
private string link(const Json j)
{
    const url = text(j);
    if (url.matchFirst(ctRegex!`^https://github\.com/\S{1,1000}$`).empty) unreadable();
    return url;
}

private string login(const Json raw)
{
    const name = text(at(at(raw, "user"), "login"));
    return name.matchFirst(ctRegex!`^[A-Za-z0-9-]{1,39}(?:\[bot\])?$`).empty ? "ghost" : name;
}

private string association(const Json raw)
{
    const a = text(at(raw, "author_association"));
    return a.matchFirst(ctRegex!`^[A-Z_]{1,40}$`).empty ? "NONE" : a;
}

// A time as GitHub writes it; empty when it is none.
private string stamp(const Json j)
{
    const s = text(j);
    return s.matchFirst(ctRegex!`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$`).empty ? null : s;
}

private string oneLine(string s, size_t max)
{
    import std.string : strip;

    char[] clean;
    foreach (char c; s) clean ~= c < 0x20 || c == 0x7f ? ' ' : c;
    auto t = (cast(string) clean).strip;
    return t.length > max ? t[0 .. max] : t;
}

/**
 * When GitHub is limiting requests, the time it asks to be left alone until, in milliseconds since 1970;
 * zero when the answer is not a limit. It says so with 429, or with 403 and either how long to wait or
 * that nothing is left of the allowance.
 */
long limitedUntil(const Answer a, long now)
{
    const delay = a.header("retry-after"), reset = a.header("x-ratelimit-reset");
    if (!(a.status == 429 || (a.status == 403 && (delay.length || a.header("x-ratelimit-remaining") == "0")))) return 0;
    static long number(string s)
    {
        try return s.to!long;
        catch (Exception) return 0;
    }

    const wait = now + number(delay) * 1000, until = number(reset) * 1000;
    const retry = wait > until ? wait : until;
    return retry > now ? retry : now + 60_000;
}

/// GitHub's API, asked with one token.
final class GitHubApi
{
    private Wire wire;
    private string token;

    /// The time now, in milliseconds since 1970.
    long delegate() clock;

    this(Wire wire, string token)
    {
        import std.datetime.systime : Clock;

        this.wire = wire;
        this.token = token;
        clock = () => Clock.currStdTime / 10_000 - 62_135_596_800_000;
    }

    /// One request, answered whatever the status.
    Answer ask(string method, string path, string body = null, Duration timeout = 8.seconds, size_t limit = 2 * 1024 * 1024, string[string] more = null)
    {
        Ask a = {method: method, url: GITHUB_API ~ path, body: body, timeout: timeout, limit: limit};
        a.headers = ["Accept": "application/vnd.github+json", "Authorization": "Bearer " ~ token, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "headcount"];
        if (body.length) a.headers["Content-Type"] = "application/json";
        foreach (name, value; more) a.headers[name] = value;
        return wire.send(a);
    }

    private static Json parsed(const Answer a)
    {
        try return parseJsonString(a.body);
        catch (Exception) unreadable();
    }

    /// What a read answers. Anything but success is refused with its status alone.
    Json read(string path, Duration timeout = 8.seconds, size_t limit = 2 * 1024 * 1024)
    {
        const a = ask("GET", path, null, timeout, limit);
        if (a.status < 200 || a.status > 299) throw new ForgeRefused("GitHub answered " ~ a.status.to!string ~ ".", a.status, limitedUntil(a, clock()));
        return parsed(a);
    }

    /// A change that was refused, with GitHub's own reason and what the token needs.
    ForgeRefused refusal(const Answer a)
    {
        string reason;
        try
        {
            const b = parseJsonString(a.body.length > 64 * 1024 ? a.body[0 .. 64 * 1024] : a.body);
            string[] parts;
            if (text(at(b, "message")).length) parts ~= text(at(b, "message"));
            if (at(b, "errors").type == Json.Type.array)
                foreach (e; at(b, "errors"))
                {
                    const said = e.type == Json.Type.string ? e.get!string : text(at(e, "message"));
                    if (said.length) parts ~= said;
                }
            reason = oneLine(parts.join(": "), 300);
        }
        catch (Exception) {}
        const until = limitedUntil(a, clock());
        const hint = until ? " GitHub rate limited the request; try again later."
            : a.status == 401 || a.status == 403 || a.status == 404 ? " The connected token needs Contents and Pull requests: Read and write on this repository." : "";
        return new ForgeRefused("GitHub refused the change (" ~ a.status.to!string ~ (reason.length ? ": " ~ reason : "") ~ ")." ~ hint, a.status, until);
    }

    /// A change, answered with what GitHub made of it.
    Json change(string method, string path, Json payload)
    {
        const a = ask(method, path, payload.toString);
        if (a.status < 200 || a.status > 299) throw refusal(a);
        return parsed(a);
    }

    /// A query or a change in GitHub's other API, which alone knows drafts and review threads.
    Json graph(string query, Json variables)
    {
        const a = ask("POST", "/graphql", Json(["query": Json(query), "variables": variables]).toString);
        if (a.status < 200 || a.status > 299) throw refusal(a);
        const b = parsed(a);
        const errors = at(b, "errors");
        if (errors.type == Json.Type.array && errors.length)
        {
            import std.regex : regex;

            const reason = oneLine(text(at(errors[0], "message")), 300);
            throw new ForgeRefused("GitHub refused the change" ~ (reason.length ? ": " ~ reason : ".")
                ~ (!reason.matchFirst(ctRegex!(`permission|not accessible|forbidden`, "i")).empty ? " The connected token needs Pull requests: Read and write on this repository." : ""), 200);
        }
        if (at(b, "data").type != Json.Type.object) unreadable();
        return at(b, "data");
    }

    /// Open a repository by its ID, under the name it has now.
    GitHubRepository open(string repositoryId)
    {
        if (!isId(repositoryId)) throw new ForgeError("The forge account no longer lists this repository.");
        const repo = read("/repositories/" ~ repositoryId, 30.seconds);
        if (idOf(at(repo, "id")) != repositoryId || !isRepositoryName(text(at(repo, "full_name")))) throw new ForgeError("GitHub returned a different repository.");
        return new GitHubRepository(this, repositoryId, text(at(repo, "full_name")));
    }
}

final class GitHubRepository : Repository
{
    private GitHubApi api;
    private string id_, name_;

    private this(GitHubApi api, string id, string name)
    {
        this.api = api;
        id_ = id;
        name_ = name;
    }

    override string id() const => id_;
    override string name() const => name_;
    private string path() const => "/repos/" ~ name_;

    private Pull view(const Json raw, long number = 0)
    {
        const n = idOf(at(raw, "number"));
        if (!isId(n) || (number && n != number.to!string) || idOf(at(at(at(raw, "base"), "repo"), "id")) != id_) throw new ForgeError("GitHub returned a different pull request.");
        const link = text(at(raw, "html_url"));
        if (link.length < WEB.length + 1 || link[0 .. WEB.length + 1] != WEB ~ "/") unreadable();
        Pull p = {number: n.to!long, node: checked!isNode(text(at(raw, "node_id"))), url: link, open: text(at(raw, "state")) == "open",
            merged: at(raw, "merged").type == Json.Type.bool_ && at(raw, "merged").get!bool, draft: at(raw, "draft").type == Json.Type.bool_ && at(raw, "draft").get!bool,
            head: checked!isCommit(text(at(at(raw, "head"), "sha"))), headRef: checked!isRef(text(at(at(raw, "head"), "ref"))),
            headRepository: idOf(at(at(at(raw, "head"), "repo"), "id")), base: checked!isRef(text(at(at(raw, "base"), "ref"))), title: text(at(raw, "title"))};
        const main = text(at(at(at(raw, "base"), "repo"), "default_branch"));
        if (main.length) p.defaultBranch = checked!isRef(main);
        p.mergedAt = stamp(at(raw, "merged_at"));
        if (isCommit(text(at(raw, "merge_commit_sha")))) p.mergeCommit = text(at(raw, "merge_commit_sha"));
        return p;
    }

    override Pull pull(long number)
    {
        return view(api.read(path ~ "/pulls/" ~ checked!isId(number.to!string)), number);
    }

    override Nullable!Pull pullIfChanged(long number, ref string validator)
    {
        const known = !validator.matchFirst(ctRegex!`^(?:W/)?"[ -!#-~]{1,160}"$`).empty;
        const a = api.ask("GET", path ~ "/pulls/" ~ checked!isId(number.to!string), null, 8.seconds, 2 * 1024 * 1024, known ? ["If-None-Match": validator] : null);
        if (a.status == 304 && known) return Nullable!Pull.init;
        validator = null;
        if (a.status < 200 || a.status > 299) throw new ForgeRefused("GitHub answered " ~ a.status.to!string ~ ".", a.status, limitedUntil(a, api.clock()));
        auto read = view(GitHubApi.parsed(a), number);
        validator = a.header("etag");
        return Nullable!Pull(read);
    }

    override Pull createPull(NewPull p)
    {
        return view(api.change("POST", path ~ "/pulls", Json(["title": Json(p.title), "body": Json(p.body), "head": Json(checked!isRef(p.head)), "base": Json(checked!isRef(p.base)),
            "draft": Json(p.draft), "maintainer_can_modify": Json(false)])));
    }

    override Pull editPull(long number, Nullable!string title, Nullable!string body)
    {
        auto change = Json.emptyObject;
        if (!title.isNull) change["title"] = title.get;
        if (!body.isNull) change["body"] = body.get;
        return view(api.change("PATCH", path ~ "/pulls/" ~ checked!isId(number.to!string), change), number);
    }

    override Pull closePull(long number)
    {
        const raw = api.change("PATCH", path ~ "/pulls/" ~ checked!isId(number.to!string), Json(["state": Json("closed")]));
        const merged = at(raw, "merged");
        if (merged.type == Json.Type.bool_ && merged.get!bool) throw new ForgeError("The pull request was merged before it could be closed.");
        if (text(at(raw, "state")) != "closed" || merged.type != Json.Type.bool_) throw new ForgeError("GitHub did not confirm that the pull request closed without merging.");
        return view(raw, number);
    }

    override bool setDraft(const Pull pull, bool draft)
    {
        const field = draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
        const data = api.graph("mutation($id:ID!){" ~ field ~ "(input:{pullRequestId:$id}){pullRequest{id isDraft}}}", Json(["id": Json(checked!isNode(pull.node))]));
        const result = at(at(data, field), "pullRequest");
        if (text(at(result, "id")) != pull.node || at(result, "isDraft").type != Json.Type.bool_) unreadable();
        return at(result, "isDraft").get!bool;
    }

    override string merge(long number, string head, MergeMethod method)
    {
        const a = api.ask("PUT", path ~ "/pulls/" ~ checked!isId(number.to!string) ~ "/merge",
            Json(["sha": Json(checked!isCommit(head)), "merge_method": Json(cast(string) method)]).toString);
        if (a.status == 409) throw new ForgeRefused("GitHub did not merge: the head is no longer " ~ head[0 .. 12] ~ ". Check the new head and merge again.", 409);
        if (a.status < 200 || a.status > 299) throw api.refusal(a);
        const b = GitHubApi.parsed(a);
        if (at(b, "merged").type != Json.Type.bool_ || !at(b, "merged").get!bool) throw new ForgeError("GitHub did not report the pull request as merged.");
        return checked!isCommit(text(at(b, "sha")));
    }

    override void deleteBranch(string branch)
    {
        import std.array : split;
        import std.uri : encodeComponent;

        const a = api.ask("DELETE", path ~ "/git/refs/heads/" ~ checked!isRef(branch).split("/").map!(part => encodeComponent(part)).join("/"));
        if (a.status >= 200 && a.status <= 299) return;
        auto refused = api.refusal(a);
        if (a.status == 422 && !refused.msg.matchFirst(ctRegex!(`Reference does not exist`, "i")).empty) return;
        throw refused;
    }

    override long behindBy(string base, string head)
    {
        import std.uri : encodeComponent;

        const b = api.read(path ~ "/compare/" ~ encodeComponent(checked!isRef(base)) ~ "..." ~ checked!isCommit(head) ~ "?per_page=1");
        if (at(b, "behind_by").type != Json.Type.int_ || at(b, "behind_by").get!long < 0) unreadable("GitHub returned no behind_by count");
        return at(b, "behind_by").get!long;
    }

    override Check[] checks(string head)
    {
        const b = api.read(path ~ "/commits/" ~ checked!isCommit(head) ~ "/check-runs?filter=latest&per_page=100");
        const runs = at(b, "check_runs");
        if (runs.type != Json.Type.array || at(b, "total_count").type != Json.Type.int_ || at(b, "total_count").get!long > 100 || runs.length != at(b, "total_count").get!long)
            unreadable("Invalid GitHub check inventory");
        Check[] found;
        foreach (run; runs)
        {
            if (text(at(run, "head_sha")) != head) unreadable("GitHub returned a check for a different commit");
            const link = text(at(run, "html_url")), name = text(at(run, "name")), publisher = text(at(at(run, "app"), "slug"));
            if (link.length < WEB.length + 1 || link[0 .. WEB.length + 1] != WEB ~ "/") unreadable("Invalid GitHub check link");
            if (!name.length || name.length > 200 || name.canFind!(c => c < 0x20) || publisher.matchFirst(ctRegex!`^[\w-]{1,100}$`).empty || !isId(idOf(at(run, "id")))) unreadable();
            const status = text(at(run, "status")), conclusion = text(at(run, "conclusion"));
            const state = status == "completed" ? conclusion == "success" ? CheckState.success
                : ["failure", "timed_out", "cancelled", "action_required"].canFind(conclusion) ? CheckState.failure : CheckState.other
                : status == "in_progress" ? CheckState.running : CheckState.queued;
            found ~= Check(name, publisher, idOf(at(run, "id")).to!long, link, state);
        }
        return found;
    }

    // A comment as GitHub lists it. Who it is and where it is must be sound; what describes it falls back.
    private static Comment made(string kind, const Json raw, string number)
    {
        import std.algorithm : endsWith;

        if (!isId(idOf(at(raw, "id")))) unreadable();
        const parent = text(at(raw, kind == "issue_comment" ? "issue_url" : "pull_request_url"));
        if (parent.length && !parent.endsWith((kind == "issue_comment" ? "/issues/" : "/pulls/") ~ number)) throw new ForgeError("GitHub returned feedback for a different pull request");
        const whole = text(at(raw, "body")), kept = bounded(whole, BODY_KEPT);
        Comment c = {id: idOf(at(raw, "id")).to!long, kind: kind, node: isNode(text(at(raw, "node_id"))) ? text(at(raw, "node_id")) : null, url: link(at(raw, "html_url")),
            author: login(raw), association: association(raw), body: kept, truncated: kept.length < whole.length,
            createdAt: stamp(at(raw, "created_at")).length ? stamp(at(raw, "created_at")) : "1970-01-01T00:00:00.000Z", updatedAt: stamp(at(raw, "updated_at"))};
        if (kind == "review")
        {
            const submitted = stamp(.at(raw, "submitted_at"));
            if (submitted.length) c.createdAt = submitted;
            const state = text(at(raw, "state"));
            c.state = ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING"].canFind(state) ? state : "COMMENTED";
            if (isCommit(text(at(raw, "commit_id")))) c.commit = text(at(raw, "commit_id"));
        }
        if (kind == "review_comment")
        {
            const path = text(at(raw, "path"));
            if (path.length && path.length <= 1024 && !path.canFind!(ch => ch < 0x20 || ch == 0x7f)) c.path = path;
            foreach (key; ["line", "original_line"])
                if (!c.line && at(raw, key).type == Json.Type.int_ && at(raw, key).get!long > 0) c.line = at(raw, key).get!long;
            if (isId(idOf(at(raw, "in_reply_to_id")))) c.inReplyTo = idOf(at(raw, "in_reply_to_id")).to!long;
            if (isId(idOf(at(raw, "pull_request_review_id")))) c.review = idOf(at(raw, "pull_request_review_id")).to!long;
            if (isCommit(text(at(raw, "commit_id")))) c.commit = text(at(raw, "commit_id"));
        }
        return c;
    }

    private bool here(string url, string kind) const
    {
        import std.algorithm : startsWith;
        import std.uni : toLower;

        return url.toLower.startsWith((WEB ~ "/" ~ name_ ~ "/" ~ kind ~ "/").toLower);
    }

    // An issue as GitHub lists it. Pull requests, which it lists among issues, are none.
    private Nullable!Issue issueOf(const Json raw)
    {
        import std.algorithm : endsWith;

        if (at(raw, "pull_request").type != Json.Type.undefined && at(raw, "pull_request").type != Json.Type.null_) return Nullable!Issue.init;
        const id = checked!isId(idOf(at(raw, "id"))), number = checked!isId(idOf(at(raw, "number"))), url = link(at(raw, "html_url"));
        if (!here(url, "issues") || !url.endsWith("/issues/" ~ number)) throw new ForgeError("GitHub returned an issue from a different repository");
        const whole = text(at(raw, "body")), kept = bounded(whole, BODY_KEPT);
        Issue i = {id: id.to!long, number: number.to!long, url: url, title: bounded(text(at(raw, "title")), TITLE_KEPT), body: kept, truncated: kept.length < whole.length,
            open: text(at(raw, "state")) != "closed", author: login(raw), association: association(raw),
            createdAt: stamp(at(raw, "created_at")).length ? stamp(at(raw, "created_at")) : "1970-01-01T00:00:00.000Z", updatedAt: stamp(at(raw, "updated_at"))};
        if (!i.updatedAt.length) unreadable();
        if (!text(at(raw, "state_reason")).matchFirst(ctRegex!`^[a-z_]{1,40}$`).empty) i.reason = text(at(raw, "state_reason"));
        if (at(raw, "comments").type == Json.Type.int_ && at(raw, "comments").get!long >= 0) i.comments = at(raw, "comments").get!long;
        if (at(raw, "labels").type == Json.Type.array)
            foreach (label; at(raw, "labels"))
            {
                const name = label.type == Json.Type.string ? label.get!string : text(at(label, "name"));
                if (name.length) i.labels ~= name;
            }
        return Nullable!Issue(i);
    }

    override Comment comment(long number, NewComment c)
    {
        const n = checked!isId(number.to!string);
        if (c.inReplyTo)
            return made("review_comment", api.change("POST", path ~ "/pulls/" ~ n ~ "/comments/" ~ checked!isId(c.inReplyTo.to!string) ~ "/replies", Json(["body": Json(c.body)])), n);
        if (c.path.length)
        {
            if (c.path.length > 1024 || c.path.canFind!(ch => ch < 0x20 || ch == 0x7f)) unreadable("That is not a file path.");
            auto payload = Json(["body": Json(c.body), "commit_id": Json(checked!isCommit(c.commit)), "path": Json(c.path), "line": Json(c.line), "side": Json(c.side)]);
            if (c.startLine)
            {
                payload["start_line"] = c.startLine;
                payload["start_side"] = c.side;
            }
            return made("review_comment", api.change("POST", path ~ "/pulls/" ~ n ~ "/comments", payload), n);
        }
        return made("issue_comment", api.change("POST", path ~ "/issues/" ~ n ~ "/comments", Json(["body": Json(c.body)])), n);
    }

    // One reading that says "unchanged" when what the validator names still stands.
    private static struct Page
    {
        bool unchanged;
        string validator;
        Json body;
        bool more; /// the forge says another page follows
    }

    private Page conditional(string rest, string validator, size_t limit = 2 * 1024 * 1024)
    {
        const known = isValidator(validator);
        const a = api.ask("GET", path ~ rest, null, 8.seconds, limit, known ? ["If-None-Match": validator] : null);
        if (a.status == 304) return Page(true, validator);
        if (a.status < 200 || a.status > 299) throw new ForgeRefused("GitHub answered " ~ a.status.to!string ~ ".", a.status, limitedUntil(a, api.clock()));
        const tag = a.header("etag");
        return Page(false, isValidator(tag) ? tag : null, GitHubApi.parsed(a), !a.header("link").matchFirst(ctRegex!`(?:^|,)\s*<[^>]+>;\s*rel="next"`).empty);
    }

    /**
     * The pull request's state, then each list of what was said on it from its last known page on, each page
     * read only if it changed. A full last page always leads to the next, so nothing hides behind a page that
     * did not change; and every so often the lists are read from their first page, to notice what was edited
     * or deleted earlier in them.
     */
    override Feedback feedback(long number, string kept, bool wantThreads)
    {
        const n = checked!isId(number.to!string);
        Json cursors = Json.emptyObject;
        try
            if (kept.length) cursors = parseJsonString(kept);
        catch (Exception) {}
        if (cursors.type != Json.Type.object) cursors = Json.emptyObject;
        auto pull = conditional("/pulls/" ~ n, text(at(cursors, "pull")));
        if (!pull.unchanged)
        {
            const state = text(at(pull.body, "state"));
            if (idOf(at(pull.body, "number")) != n || idOf(at(at(at(pull.body, "base"), "repo"), "id")) != id_ || (state != "open" && state != "closed"))
                throw new ForgeError("GitHub returned a different pull request");
            cursors["open"] = state == "open";
            if (pull.validator.length) cursors["pull"] = pull.validator;
            else cursors.remove("pull");
        }
        if (at(cursors, "open").type != Json.Type.bool_) throw new ForgeError("GitHub did not report the pull request state");
        Feedback read = {open: at(cursors, "open").get!bool, complete: true, threadsComplete: true};
        if (!read.open)
        {
            read.cursors = cursors.toString;
            return read;
        }
        bool inlineChanged;
        size_t reads;
        const now = api.clock();
        foreach (kind; ["issue_comment", "review", "review_comment"])
        {
            const base = (kind == "issue_comment" ? "/issues/" : "/pulls/") ~ n ~ (kind == "review" ? "/reviews" : "/comments");
            const was = at(cursors, kind);
            string[] validators;
            long[] counts;
            if (at(was, "etags").type == Json.Type.array)
                foreach (e; at(was, "etags")) validators ~= text(e);
            if (at(was, "counts").type == Json.Type.array)
                foreach (c; at(was, "counts")) counts ~= c.type == Json.Type.int_ ? c.get!long : 0;
            counts.length = validators.length;
            long swept = at(was, "sweptAt").type == Json.Type.int_ ? at(was, "sweptAt").get!long : -1;
            const sweep = swept < 0 || now - swept >= FEEDBACK_SWEEP_MS || now < swept;
            size_t page = sweep || !validators.length ? 1 : validators.length;
            if (sweep) swept = now;
            for (;;)
            {
                if (reads++ >= FEEDBACK_PAGES)
                {
                    read.complete = false;
                    break;
                }
                if (validators.length < page)
                {
                    validators.length = page;
                    counts.length = page;
                }
                auto got = conditional(base ~ "?per_page=" ~ FEEDBACK_PER_PAGE.to!string ~ "&page=" ~ page.to!string, validators[page - 1], 24 * 1024 * 1024);
                long count = counts[page - 1];
                bool next = count >= FEEDBACK_PER_PAGE;
                if (!got.unchanged)
                {
                    if (got.body.type != Json.Type.array || got.body.length > FEEDBACK_PER_PAGE) throw new ForgeError("Invalid GitHub feedback list");
                    foreach (raw; got.body) read.items ~= made(kind, raw, n);
                    if (kind == "review_comment" && got.body.length) inlineChanged = true;
                    validators[page - 1] = got.validator;
                    counts[page - 1] = count = got.body.length;
                    next = got.more || count >= FEEDBACK_PER_PAGE;
                }
                if (!next || (count == 0 && page > 1))
                {
                    // Pages past the end of a list that shrank are forgotten.
                    validators.length = page;
                    counts.length = page;
                    break;
                }
                page++;
            }
            cursors[kind] = Json(["etags": Json(validators.map!(v => v.length ? Json(v) : Json(null)).array), "counts": Json(counts.map!(c => Json(c)).array), "sweptAt": Json(swept)]);
        }
        // An inventory of threads left unfinished is carried on before a fresh one is begun.
        if (wantThreads || inlineChanged || at(cursors, "threads").type == Json.Type.object)
        {
            try
            {
                auto resume = at(cursors, "threads");
                read.threadsComplete = threads(number, resume);
                read.threadsRead = true;
                if (at(resume, "threads").type == Json.Type.array)
                    foreach (t; at(resume, "threads"))
                    {
                        Thread thread = {node: text(at(t, "node_id")), resolved: at(t, "resolved").get!bool, outdated: at(t, "outdated").get!bool, path: text(at(t, "path")),
                            line: at(t, "line").type == Json.Type.int_ ? at(t, "line").get!long : 0};
                        foreach (c; at(t, "comment_ids")) thread.comments ~= c.get!string.to!long;
                        read.threads ~= thread;
                    }
                if (read.threadsComplete) cursors.remove("threads");
                else cursors["threads"] = resume;
            }
            catch (ForgeRefused e) throw e;
            catch (Exception) {}
        }
        read.cursors = cursors.toString;
        return read;
    }

    /**
     * The review threads of a pull request and whether each is resolved, which only GitHub's other API tells:
     * the pages of threads, then the later pages of comments of each long thread. `state` is where an earlier
     * reading stopped and is left where this one does. Returns whether the end was reached.
     */
    private bool threads(long number, ref Json state)
    {
        import std.array : split;

        enum INFO = "pageInfo{hasNextPage endCursor}";
        const parts = name_.split("/");
        static string following(const Json connection)
        {
            const info = at(connection, "pageInfo");
            if (at(connection, "nodes").type != Json.Type.array || at(connection, "nodes").length > 100 || at(info, "hasNextPage").type != Json.Type.bool_)
                throw new ForgeError("GitHub returned unreadable review threads");
            if (!at(info, "hasNextPage").get!bool) return null;
            const cursor = text(at(info, "endCursor"));
            if (cursor.matchFirst(ctRegex!`^[A-Za-z0-9+/=_:-]{1,400}$`).empty) throw new ForgeError("GitHub returned unreadable review threads");
            return cursor;
        }

        static Json ids(const Json connection)
        {
            Json[] found;
            foreach (c; at(connection, "nodes")) found ~= Json(checked!isId(idOf(at(c, "databaseId"))));
            return Json(found);
        }

        if (state.type != Json.Type.object || at(state, "threads").type != Json.Type.array || at(state, "pending").type != Json.Type.array)
            state = Json(["threads": Json.emptyArray, "started": Json(false), "pending": Json.emptyArray]);
        size_t queries;
        while (!(at(state, "started").type == Json.Type.bool_ && at(state, "started").get!bool) || text(at(state, "after")).length)
        {
            if (queries++ >= THREAD_QUERIES) return false;
            const data = api.graph("query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){"
                ~ "reviewThreads(first:100,after:$after){" ~ INFO ~ " nodes{id isResolved isOutdated path line comments(first:100){" ~ INFO ~ " nodes{databaseId}}}}}}}",
                Json(["owner": Json(parts[0]), "name": Json(parts[1]), "number": Json(number), "after": text(at(state, "after")).length ? at(state, "after") : Json(null)]));
            const listed = at(at(at(data, "repository"), "pullRequest"), "reviewThreads");
            const next = following(listed);
            foreach (node; at(listed, "nodes"))
            {
                if (at(node, "isResolved").type != Json.Type.bool_) throw new ForgeError("GitHub returned unreadable review threads");
                const more = following(at(node, "comments"));
                const path = text(at(node, "path"));
                auto thread = Json(["node_id": Json(checked!isNode(text(at(node, "id")))), "resolved": at(node, "isResolved"),
                    "outdated": Json(at(node, "isOutdated").type == Json.Type.bool_ && at(node, "isOutdated").get!bool),
                    "path": path.length && path.length <= 1024 && !path.canFind!(ch => ch < 0x20 || ch == 0x7f) ? Json(path) : Json(null),
                    "line": at(node, "line").type == Json.Type.int_ && at(node, "line").get!long > 0 ? at(node, "line") : Json(null), "comment_ids": ids(at(node, "comments"))]);
                state["threads"] ~= thread;
                if (more.length) state["pending"] ~= Json(["node_id": thread["node_id"], "after": Json(more)]);
            }
            state["started"] = true;
            if (next.length) state["after"] = next;
            else state.remove("after");
        }
        while (state["pending"].length)
        {
            if (queries++ >= THREAD_QUERIES) return false;
            auto entry = state["pending"][0];
            const data = api.graph("query($id:ID!,$after:String){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$after){" ~ INFO ~ " nodes{databaseId}}}}}",
                Json(["id": entry["node_id"], "after": entry["after"]]));
            const comments = at(at(data, "node"), "comments");
            const more = following(comments);
            foreach (i; 0 .. state["threads"].length)
                if (state["threads"][i]["node_id"] == entry["node_id"])
                    foreach (id; ids(comments)) state["threads"][i]["comment_ids"] ~= id;
            if (more.length) state["pending"][0]["after"] = more;
            else state["pending"] = Json(state["pending"].get!(Json[])[1 .. $]);
        }
        return true;
    }

    override bool resolveThread(long number, string thread, bool resolved)
    {
        const id = checked!isNode(thread);
        const found = api.graph("query($id:ID!){node(id:$id){... on PullRequestReviewThread{id pullRequest{number repository{databaseId}}}}}", Json(["id": Json(id)]));
        const owner = at(at(found, "node"), "pullRequest");
        if (text(at(at(found, "node"), "id")) != id || idOf(at(owner, "number")) != number.to!string || idOf(at(at(owner, "repository"), "databaseId")) != id_)
            throw new ForgeError("That review thread is not on this pull request.");
        const field = resolved ? "resolveReviewThread" : "unresolveReviewThread";
        const data = api.graph("mutation($id:ID!){" ~ field ~ "(input:{threadId:$id}){thread{id isResolved}}}", Json(["id": Json(id)]));
        const after = at(at(data, field), "thread");
        if (text(at(after, "id")) != id || at(after, "isResolved").type != Json.Type.bool_) unreadable();
        return at(after, "isResolved").get!bool;
    }

    // A change to an issue. What is refused is refused with its status alone: whoever asked says what it means.
    private Json issueChange(string method, string rest, Json payload)
    {
        const a = api.ask(method, path ~ rest, payload.toString);
        if (a.status < 200 || a.status > 299) throw new ForgeRefused("GitHub answered " ~ a.status.to!string ~ ".", a.status, limitedUntil(a, api.clock()));
        return GitHubApi.parsed(a);
    }

    override Issue issue(long number)
    {
        auto found = issueOf(api.read(path ~ "/issues/" ~ checked!isId(number.to!string)));
        if (found.isNull || found.get.number != number) throw new ForgeError("That number does not identify a GitHub issue in this repository.");
        return found.get;
    }

    override Comment commentIssue(long number, string body)
    {
        import std.algorithm : canFind;

        const n = checked!isId(number.to!string);
        const raw = issueChange("POST", "/issues/" ~ n ~ "/comments", Json(["body": Json(body)]));
        auto c = made("issue_comment", raw, n);
        if (!here(c.url, "issues") || !c.url.canFind("/issues/" ~ n ~ "#")) throw new ForgeError("GitHub returned a comment for a different issue.");
        if (!c.updatedAt.length) unreadable();
        c.on = number;
        return c;
    }

    override Issue setIssueOpen(long number, bool open, string reason = null)
    {
        auto changed = issueOf(issueChange("PATCH", "/issues/" ~ checked!isId(number.to!string),
            Json(["state": Json(open ? "open" : "closed"), "state_reason": Json(open ? "reopened" : reason.length ? reason : "completed")])));
        if (changed.isNull || changed.get.number != number || changed.get.open != open) throw new ForgeError("GitHub did not confirm the issue state change.");
        return changed.get;
    }
}

unittest
{
    import std.exception : collectException, collectExceptionMsg;
    import headcount.forge.http : TestWire;

    enum HEAD = "0123456789abcdef0123456789abcdef01234567", MERGED = "89abcdef0123456789abcdef0123456789abcdef";
    static string pullJson(string state = "open", bool merged = false, bool draft = false, string repo = "42")
        => `{"number":7,"node_id":"PR_x1","html_url":"https://github.com/acme/site/pull/7","state":"` ~ state ~ `","merged":` ~ (merged ? "true" : "false") ~ `,"draft":`
            ~ (draft ? "true" : "false") ~ `,"title":"Fix login","head":{"sha":"` ~ HEAD ~ `","ref":"ada/login","repo":{"id":42}},"base":{"ref":"master","repo":{"id":` ~ repo
            ~ `,"default_branch":"master"}}}`;

    auto wire = new TestWire;
    Answer[string] canned;
    wire.answer = (Ask a) {
        const key = a.method ~ " " ~ a.url[GITHUB_API.length .. $];
        return key in canned ? canned[key] : Answer(404, null, `{"message":"Not Found"}`);
    };
    auto api = new GitHubApi(wire, "ghp_secret");
    api.clock = () => 1_000_000L;

    // A repository is opened by its ID and known by the name it has now; every request carries the token and nothing follows a redirect.
    canned["GET /repositories/42"] = Answer(200, null, `{"id":42,"full_name":"acme/site"}`);
    auto repo = api.open("42");
    assert(repo.name == "acme/site" && repo.id == "42" && wire.asked[0].headers["Authorization"] == "Bearer ghp_secret" && wire.asked[0].headers["X-GitHub-Api-Version"] == "2022-11-28");
    canned["GET /repositories/43"] = Answer(200, null, `{"id":44,"full_name":"acme/other"}`);
    assert(collectExceptionMsg(api.open("43")) == "GitHub returned a different repository." && collectExceptionMsg(api.open("x")) == "The forge account no longer lists this repository.");

    // A pull request is read whole, and one of another repository is not believed.
    canned["GET /repos/acme/site/pulls/7"] = Answer(200, null, pullJson());
    const p = repo.pull(7);
    assert(p.number == 7 && p.open && !p.merged && !p.draft && p.head == HEAD && p.headRef == "ada/login" && p.headRepository == "42" && p.base == "master" && p.defaultBranch == "master");
    canned["GET /repos/acme/site/pulls/8"] = Answer(200, null, pullJson("open", false, false, "99"));
    assert(collectExceptionMsg(repo.pull(8)) == "GitHub returned a different pull request.");

    // A read that is refused says so with its status; a limit says when to come back.
    auto missing = cast(ForgeRefused) collectException(repo.pull(9));
    assert(missing !is null && missing.status == 404 && !missing.retryAt && !missing.denied);
    canned["GET /repos/acme/site/pulls/10"] = Answer(403, ["x-ratelimit-remaining": "0", "x-ratelimit-reset": "2000"], "{}");
    auto limited = cast(ForgeRefused) collectException(repo.pull(10));
    assert(limited.retryAt == 2_000_000 && !limited.denied);
    assert(limitedUntil(Answer(429), 5) == 60_005 && limitedUntil(Answer(403, ["retry-after": "30"]), 1000) == 31_000 && limitedUntil(Answer(403), 5) == 0 && limitedUntil(Answer(200), 5) == 0);
    canned["GET /repos/acme/site/pulls/11"] = Answer(401, null, "{}");
    assert((cast(ForgeRefused) collectException(repo.pull(11))).denied);

    // Opening one: what is asked for, and what GitHub made.
    canned["POST /repos/acme/site/pulls"] = Answer(201, null, pullJson("open", false, true));
    const made = repo.createPull(NewPull("Fix login", "Why.", "ada/login", "master", true));
    const sent = parseJsonString(wire.asked[$ - 1].body);
    assert(made.draft && sent["head"] == "ada/login" && sent["draft"] == true && sent["maintainer_can_modify"] == false && wire.asked[$ - 1].headers["Content-Type"] == "application/json");
    assert(collectExceptionMsg(repo.createPull(NewPull("t", "b", "../x", "master"))) == "GitHub returned an unreadable answer.");
    // A change that is refused carries GitHub's reason, on one line, and what the token needs.
    canned["PATCH /repos/acme/site/pulls/7"] = Answer(403, null, `{"message":"Resource not accessible\nby token","errors":[{"message":"nope"}]}`);
    assert(collectExceptionMsg(repo.editPull(7, Nullable!string("New"), Nullable!string.init))
        == "GitHub refused the change (403: Resource not accessible by token: nope). The connected token needs Contents and Pull requests: Read and write on this repository.");
    // Closing: merged first is said; closed is confirmed.
    canned["PATCH /repos/acme/site/pulls/7"] = Answer(200, null, pullJson("closed", true));
    assert(collectExceptionMsg(repo.closePull(7)) == "The pull request was merged before it could be closed.");
    canned["PATCH /repos/acme/site/pulls/7"] = Answer(200, null, pullJson("closed"));
    assert(!repo.closePull(7).open);

    // Draft and ready go through the other API.
    canned["POST /graphql"] = Answer(200, null, `{"data":{"markPullRequestReadyForReview":{"pullRequest":{"id":"PR_x1","isDraft":false}}}}`);
    assert(!repo.setDraft(p, false) && parseJsonString(wire.asked[$ - 1].body)["variables"]["id"] == "PR_x1");
    canned["POST /graphql"] = Answer(200, null, `{"errors":[{"message":"Resource not accessible by personal access token"}]}`);
    assert(collectExceptionMsg(repo.setDraft(p, true)) == "GitHub refused the change: Resource not accessible by personal access token The connected token needs Pull requests: Read and write on this repository.");

    // A merge names the head it was checked at; a head that moved is refused by GitHub itself.
    canned["PUT /repos/acme/site/pulls/7/merge"] = Answer(200, null, `{"merged":true,"sha":"` ~ MERGED ~ `"}`);
    assert(repo.merge(7, HEAD, MergeMethod.squash) == MERGED && parseJsonString(wire.asked[$ - 1].body)["sha"] == HEAD && parseJsonString(wire.asked[$ - 1].body)["merge_method"] == "squash");
    canned["PUT /repos/acme/site/pulls/7/merge"] = Answer(409, null, `{"message":"Head branch was modified"}`);
    assert(collectExceptionMsg(repo.merge(7, HEAD, MergeMethod.merge)) == "GitHub did not merge: the head is no longer 0123456789ab. Check the new head and merge again.");

    // A branch already gone counts as deleted.
    canned["DELETE /repos/acme/site/git/refs/heads/ada/login"] = Answer(422, null, `{"message":"Reference does not exist"}`);
    repo.deleteBranch("ada/login");
    canned["DELETE /repos/acme/site/git/refs/heads/ada/login"] = Answer(403, null, `{"message":"No"}`);
    assert(collectException(repo.deleteBranch("ada/login")) !is null);

    canned["GET /repos/acme/site/compare/master..." ~ HEAD ~ "?per_page=1"] = Answer(200, null, `{"behind_by":3}`);
    assert(repo.behindBy("master", HEAD) == 3);

    // Read again with what GitHub gave the last reading, a pull request that has not changed is not sent again.
    string validator;
    canned["GET /repos/acme/site/pulls/7"] = Answer(200, ["etag": `W/"abc"`], pullJson("closed", true)[0 .. $ - 1] ~ `,"merged_at":"2026-12-20T00:00:00Z","merge_commit_sha":"` ~ MERGED ~ `"}`);
    const first = repo.pullIfChanged(7, validator);
    assert(!first.isNull && first.get.merged && first.get.mergedAt == "2026-12-20T00:00:00Z" && first.get.mergeCommit == MERGED && validator == `W/"abc"`);
    canned["GET /repos/acme/site/pulls/7"] = Answer(304, null, "");
    assert(repo.pullIfChanged(7, validator).isNull && wire.asked[$ - 1].headers["If-None-Match"] == `W/"abc"` && validator == `W/"abc"`);
    canned["GET /repos/acme/site/pulls/7"] = Answer(403, ["retry-after": "30"], "");
    auto paused = cast(ForgeRefused) collectException(repo.pullIfChanged(7, validator));
    assert(paused !is null && paused.retryAt == 1_030_000 && !validator.length);
    canned["GET /repos/acme/site/pulls/7"] = Answer(200, null, pullJson());

    // Checks: each one's state, and none of another commit.
    canned["GET /repos/acme/site/commits/" ~ HEAD ~ "/check-runs?filter=latest&per_page=100"] = Answer(200, null, `{"total_count":3,"check_runs":[`
        ~ `{"id":1,"name":"D backend","head_sha":"` ~ HEAD ~ `","html_url":"https://github.com/acme/site/runs/1","status":"completed","conclusion":"success","app":{"slug":"github-actions"}},`
        ~ `{"id":2,"name":"Full test suite","head_sha":"` ~ HEAD ~ `","html_url":"https://github.com/acme/site/runs/2","status":"in_progress","conclusion":null,"app":{"slug":"github-actions"}},`
        ~ `{"id":3,"name":"Lint","head_sha":"` ~ HEAD ~ `","html_url":"https://github.com/acme/site/runs/3","status":"completed","conclusion":"timed_out","app":{"slug":"github-actions"}}]}`);
    const checks = repo.checks(HEAD);
    assert(checks.map!(c => c.state).array == [CheckState.success, CheckState.running, CheckState.failure] && checks[0].name == "D backend" && checks[2].attempt == 3);

    // Comments: on the conversation, on lines, in reply.
    canned["POST /repos/acme/site/issues/7/comments"] = Answer(201, null, `{"id":900,"html_url":"https://github.com/acme/site/pull/7#issuecomment-900","user":{"login":"ada"},"body":"Done","created_at":"2026-12-22T00:00:00Z"}`);
    const said = repo.comment(7, NewComment("Done"));
    assert(said.id == 900 && said.kind == "issue_comment" && said.author == "ada");
    canned["POST /repos/acme/site/pulls/7/comments"] = Answer(201, null, `{"id":901,"node_id":"PRRC_1","html_url":"https://github.com/acme/site/pull/7#discussion_r901","user":{"login":"ada"},"author_association":"MEMBER","body":"Here",`
        ~ `"path":"src/a.d","line":12,"commit_id":"` ~ HEAD ~ `","pull_request_review_id":77,"pull_request_url":"https://api.github.com/repos/acme/site/pulls/7"}`);
    const inline = repo.comment(7, NewComment("Here", "src/a.d", 12, 10, "RIGHT", HEAD));
    assert(inline.node == "PRRC_1" && inline.association == "MEMBER" && inline.path == "src/a.d" && inline.line == 12 && inline.commit == HEAD && inline.review == 77);
    assert(inline.kind == "review_comment" && parseJsonString(wire.asked[$ - 1].body)["start_line"] == 10);
    canned["POST /repos/acme/site/pulls/7/comments/901/replies"] = Answer(201, null, `{"id":902,"html_url":"https://github.com/acme/site/pull/7#discussion_r902","user":{"login":"a b"},"body":"Yes","in_reply_to_id":901}`);
    const reply = repo.comment(7, NewComment(body: "Yes", inReplyTo: 901));
    assert(reply.id == 902 && reply.inReplyTo == 901 && reply.author == "ghost" && reply.association == "NONE");
    // A comment said to be on another pull request, or linking elsewhere, is not taken.
    canned["POST /repos/acme/site/issues/7/comments"] = Answer(201, null, `{"id":903,"html_url":"https://github.com/acme/site/pull/8#issuecomment-903","issue_url":"https://api.github.com/repos/acme/site/issues/8"}`);
    assert(collectExceptionMsg(repo.comment(7, NewComment("Done"))) == "GitHub returned feedback for a different pull request");
    canned["POST /repos/acme/site/issues/7/comments"] = Answer(201, null, `{"id":903,"html_url":"https://evil.test/x"}`);
    assert(collectExceptionMsg(repo.comment(7, NewComment("Done"))) == "GitHub returned an unreadable answer.");

    // A review thread is resolved only once it is seen to be on this pull request.
    string threadOn = "7";
    wire.answer = (Ask a) {
        const key = a.method ~ " " ~ a.url[GITHUB_API.length .. $];
        if (key != "POST /graphql") return key in canned ? canned[key] : Answer(404, null, `{"message":"Not Found"}`);
        const query = parseJsonString(a.body)["query"].get!string;
        if (query.canFind("unresolveReviewThread")) return Answer(200, null, `{"data":{"unresolveReviewThread":{"thread":{"id":"PRRT_1","isResolved":false}}}}`);
        if (query.canFind("resolveReviewThread")) return Answer(200, null, `{"data":{"resolveReviewThread":{"thread":{"id":"PRRT_1","isResolved":true}}}}`);
        return Answer(200, null, `{"data":{"node":{"id":"PRRT_1","pullRequest":{"number":` ~ threadOn ~ `,"repository":{"databaseId":42}}}}}`);
    };
    assert(repo.resolveThread(7, "PRRT_1", true) && !repo.resolveThread(7, "PRRT_1", false));
    threadOn = "8";
    assert(collectExceptionMsg(repo.resolveThread(7, "PRRT_1", true)) == "That review thread is not on this pull request.");

    // Issues: read with every label, never a pull request; commented on; closed and opened again.
    static string issueJson(string state, string reason = "null")
        => `{"id":5001,"number":12,"html_url":"https://github.com/acme/site/issues/12","title":"Crash","body":"It fell over","state":"` ~ state ~ `","state_reason":` ~ reason
            ~ `,"labels":[{"name":"bug"},"status:blocked"],"user":{"login":"octo"},"author_association":"CONTRIBUTOR","comments":2,"created_at":"2026-12-01T00:00:00Z","updated_at":"2026-12-02T00:00:00Z"}`;
    canned["GET /repos/acme/site/issues/12"] = Answer(200, null, issueJson("open"));
    const issue = repo.issue(12);
    assert(issue.open && issue.labels == ["bug", "status:blocked"] && issue.author == "octo" && issue.comments == 2 && issue.title == "Crash" && !issue.truncated);
    canned["GET /repos/acme/site/issues/7"] = Answer(200, null, `{"id":1,"number":7,"pull_request":{"url":"x"},"html_url":"https://github.com/acme/site/pull/7"}`);
    assert(collectExceptionMsg(repo.issue(7)) == "That number does not identify a GitHub issue in this repository.");
    canned["PATCH /repos/acme/site/issues/12"] = Answer(200, null, issueJson("closed", `"not_planned"`));
    const closed = repo.setIssueOpen(12, false, "not_planned");
    assert(!closed.open && closed.reason == "not_planned" && parseJsonString(wire.asked[$ - 1].body)["state_reason"] == "not_planned");
    assert(collectExceptionMsg(repo.setIssueOpen(12, true)) == "GitHub did not confirm the issue state change.");
    canned["POST /repos/acme/site/issues/12/comments"] = Answer(201, null, `{"id":950,"html_url":"https://github.com/acme/site/issues/12#issuecomment-950","user":{"login":"ada"},`
        ~ `"body":"Fixed","created_at":"2026-12-03T00:00:00Z","updated_at":"2026-12-03T00:00:00Z","issue_url":"https://api.github.com/repos/acme/site/issues/12"}`);
    const note = repo.commentIssue(12, "Fixed");
    assert(note.id == 950 && note.on == 12 && note.body == "Fixed");
    canned["POST /repos/acme/site/issues/12/comments"] = Answer(403, null, `{"message":"Resource not accessible"}`);
    auto refused = cast(ForgeRefused) collectException(repo.commentIssue(12, "Fixed"));
    assert(refused !is null && refused.status == 403);

    // What was said on a pull request: read whole the first time, with its threads; read again, nothing that stands is sent twice.
    {
        string[string] lists = [
            "/repos/acme/site/pulls/7": pullJson(),
            "/repos/acme/site/issues/7/comments?per_page=50&page=1": `[{"id":10,"html_url":"https://github.com/acme/site/pull/7#issuecomment-10","user":{"login":"octo"},"body":"Looks fine","created_at":"2026-12-01T00:00:00Z"}]`,
            "/repos/acme/site/pulls/7/reviews?per_page=50&page=1": `[{"id":20,"html_url":"https://github.com/acme/site/pull/7#pullrequestreview-20","user":{"login":"octo"},"body":"","state":"APPROVED","submitted_at":"2026-12-02T00:00:00Z","commit_id":"` ~ HEAD ~ `"}]`,
            "/repos/acme/site/pulls/7/comments?per_page=50&page=1": `[{"id":31,"html_url":"https://github.com/acme/site/pull/7#discussion_r31","user":{"login":"octo"},"body":"Here","path":"a.d","line":3,"created_at":"2026-12-03T00:00:00Z"}]`];
        size_t graphs, unchanged;
        wire.asked = null;
        wire.answer = (Ask a) {
            const key = a.url[GITHUB_API.length .. $];
            if (key == "/graphql")
            {
                graphs++;
                return Answer(200, null, `{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[`
                    ~ `{"id":"PRRT_1","isResolved":false,"isOutdated":true,"path":"a.d","line":3,"comments":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"databaseId":31}]}}]}}}}}`);
            }
            if (key !in lists) return Answer(404, null, `{"message":"Not Found"}`);
            const tag = `"v` ~ lists[key].length.to!string ~ `"`;
            if (a.headers.get("If-None-Match", null) == tag)
            {
                unchanged++;
                return Answer(304, null, "");
            }
            return Answer(200, ["etag": tag], lists[key]);
        };
        const whole = repo.feedback(7, null, false);
        assert(whole.open && whole.complete && whole.items.map!(i => i.kind).array == ["issue_comment", "review", "review_comment"] && whole.items[1].state == "APPROVED"
            && whole.items[1].createdAt == "2026-12-02T00:00:00Z" && whole.items[1].commit == HEAD);
        assert(whole.threadsRead && whole.threadsComplete && whole.threads.length == 1 && whole.threads[0].node == "PRRT_1" && whole.threads[0].outdated
            && whole.threads[0].comments == [31] && graphs == 1 && parseJsonString(whole.cursors)["threads"].type == Json.Type.undefined);
        const again = repo.feedback(7, whole.cursors, false);
        assert(again.open && again.complete && !again.items.length && !again.threadsRead && unchanged == 4 && graphs == 1);
        // A new comment changes its page alone; a pull request that closed is read no further.
        lists["/repos/acme/site/issues/7/comments?per_page=50&page=1"] = `[{"id":10,"html_url":"https://github.com/acme/site/pull/7#issuecomment-10","user":{"login":"octo"},"body":"Looks fine"},`
            ~ `{"id":11,"html_url":"https://github.com/acme/site/pull/7#issuecomment-11","user":{"login":"octo"},"body":"One more thing"}]`;
        const more = repo.feedback(7, again.cursors, false);
        assert(more.items.map!(i => i.id).array == [10, 11] && unchanged == 7);
        lists["/repos/acme/site/pulls/7"] = pullJson("closed");
        const shut = repo.feedback(7, more.cursors, true);
        assert(!shut.open && shut.complete && !shut.items.length && graphs == 1);
    }

    // A body longer than is kept is cut between characters, counted as GitHub counts.
    assert(bounded("a😀b", 2) == "a" && bounded("a😀b", 3) == "a😀" && bounded("abc", 3) == "abc");
}

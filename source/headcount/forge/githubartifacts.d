/**
 * GitHub's pull requests, workflow runs, what those kept, and what releases carry.
 *
 * Lists come back as bounded pages of plain data, with every text GitHub gave cut and cleaned: it is theirs,
 * not ours. A download is settled here. GitHub answers with the file itself or sends the request on to
 * signed storage, and each such step must lead to an approved HTTPS storage host. The token goes to GitHub's
 * API alone, and a signed link is never in a result, a refusal or a log.
 */
module headcount.forge.githubartifacts;

import core.time : Duration, MonoTime, seconds;
import std.algorithm : canFind, map, startsWith;
import std.array : array, join;
import std.conv : to;
import std.regex : ctRegex, matchFirst;

import vibe.data.json : Json, parseJsonString;

import headcount.forge : PullHead, PullState;
import headcount.forge.githubapi : GitHubApi, GITHUB_API;
import headcount.forge.http : Answer;
import headcount.forge.repository : ArtifactQuery, Download, DownloadKind, JobQuery, LogQuery, PullQuery, PullView, ReleaseQuery, RunQuery, TookTooLong, Unavailable;

/// How many of a release's files are listed with it; one with more says how the rest are read.
enum RELEASE_ASSETS = 100;

private enum WEB = "https://github.com", HOPS = 4, JSON_LIMIT = 4 * 1024 * 1024, TEXT = 200;

private noreturn unreadable()
{
    throw new Unavailable("GitHub returned an unreadable answer.");
}

private Json at(const Json j, string key) => j.type == Json.Type.object ? cast() j[key] : Json.undefined;

// A number GitHub names something by, as text; empty when it is not one.
private string idOf(const Json j) => j.type == Json.Type.int_ && j.get!long > 0 ? j.get!long.to!string : null;

private long required(const Json j)
{
    if (!idOf(j).length) unreadable();
    return j.get!long;
}

// A text of GitHub's on one line and cut to a length, counted as GitHub counts; null when it gave none.
private Json text(const Json j, size_t limit = TEXT)
{
    import std.array : appender;
    import std.utf : byDchar, codeLength;

    if (j.type != Json.Type.string) return Json(null);
    auto o = appender!string;
    size_t units;
    bool gap;
    foreach (dchar c; j.get!string.byDchar)
    {
        const control = c < 0x20 || c == 0x7f;
        if (control && gap) continue;
        gap = control;
        const width = control ? 1 : codeLength!wchar(c);
        if (units + width > limit) break;
        units += width;
        o ~= control ? ' ' : c;
    }
    return Json(o.data);
}

private Json time(const Json j)
{
    import std.datetime.systime : SysTime;

    if (j.type != Json.Type.string) return Json(null);
    try
    {
        SysTime.fromISOExtString(j.get!string);
        return Json(j.get!string);
    }
    catch (Exception) return Json(null);
}

private Json count(const Json j) => j.type == Json.Type.int_ && j.get!long >= 0 ? Json(j.get!long) : Json(null);

private Json web(const Json j)
{
    return j.type == Json.Type.string && (j.get!string == WEB || j.get!string.startsWith(WEB ~ "/")) ? Json(j.get!string) : Json(null);
}

private bool isCommit(const Json j) => j.type == Json.Type.string && !j.get!string.matchFirst(ctRegex!`^[a-f0-9]{40}$`).empty;

/// Whether a link is somewhere a download may be fetched from, with no credential: an approved storage host, over HTTPS, on its usual port.
bool approvedStorage(string url)
{
    import std.string : indexOf, toLower;

    if (!url.startsWith("https://")) return false;
    auto authority = url["https://".length .. $];
    foreach (i, c; authority)
        if (c == '/' || c == '?' || c == '#')
        {
            authority = authority[0 .. i];
            break;
        }
    if (authority.canFind('@')) return false;
    const colon = authority.indexOf(':');
    if (colon >= 0 && authority[colon + 1 .. $] != "443" && authority[colon + 1 .. $].length) return false;
    const host = (colon < 0 ? authority : authority[0 .. colon]).toLower;
    return ["objects.githubusercontent.com", "release-assets.githubusercontent.com", "github-releases.githubusercontent.com"].canFind(host)
        || !host.matchFirst(ctRegex!`^[a-z0-9-]+\.actions\.githubusercontent\.com$`).empty || !host.matchFirst(ctRegex!`^[a-z0-9]{3,24}\.blob\.core\.windows\.net$`).empty
        || !host.matchFirst(ctRegex!`^github-production-[a-z0-9-]+\.s3\.(?:[a-z0-9-]+\.)?amazonaws\.com$`).empty;
}

// What a refusal means, naming the permission to look at: a 403 or a 404 does not say which one is missing.
private Unavailable refused(const Answer a, string permission)
{
    if (a.status == 429 || (a.status == 403 && ("retry-after" in a.headers || a.header("x-ratelimit-remaining") == "0")))
        return new Unavailable("GitHub rate limited this read. Try again later.");
    const status = a.status.to!string;
    if (a.status == 401 || a.status == 403)
        return new Unavailable("GitHub denied access (" ~ status ~ "). Check that the company's forge account has " ~ permission ~ " on this repository.");
    if (a.status == 404)
        return new Unavailable("GitHub reported the resource unavailable (404): it does not exist, or the company's forge account lacks " ~ permission ~ " on this repository.");
    if (a.status == 410) return new Unavailable("The artifact has expired; GitHub no longer keeps it.");
    return new Unavailable("GitHub refused the read (" ~ status ~ ").");
}

private enum ACTIONS = "Actions: Read", CONTENTS = "Contents: Read", PULLS = "Pull requests: Read";

private Duration left(MonoTime until)
{
    const d = until - MonoTime.currTime;
    if (d <= Duration.zero) throw new TookTooLong;
    return d;
}

private struct Page
{
    Json body;
    bool more; /// GitHub says another page follows
}

private Page get(GitHubApi api, string path, MonoTime until, string permission)
{
    const a = api.ask("GET", path, null, left(until), JSON_LIMIT);
    if (a.status < 200 || a.status > 299) throw refused(a, permission);
    Page p;
    try p.body = parseJsonString(a.body);
    catch (Exception) unreadable();
    p.more = !a.header("link").matchFirst(ctRegex!`(?:^|,)\s*<[^>]+>;\s*rel="next"`).empty;
    return p;
}

private string paging(long perPage, long page) => "per_page=" ~ perPage.to!string ~ "&page=" ~ page.to!string;

/// The head of one pull request of a repository, and whether it is open, closed or merged.
PullHead pullHead(GitHubApi api, string path, string repository, long number, MonoTime until)
{
    const pull = get(api, path ~ "/pulls/" ~ number.to!string, until, PULLS).body;
    const state = at(pull, "state");
    if (idOf(at(pull, "number")) != number.to!string || idOf(at(at(at(pull, "base"), "repo"), "id")) != repository || !isCommit(at(at(pull, "head"), "sha"))
        || (state != Json("open") && state != Json("closed"))) unreadable();
    const merged = at(pull, "merged_at").type == Json.Type.string || at(pull, "merged") == Json(true);
    return PullHead(at(at(pull, "head"), "sha").get!string, merged ? PullState.merged : state == Json("open") ? PullState.open : PullState.closed);
}

/**
 * How one pull request of a repository stands. A merged one gives the head that was merged as well as the commit
 * that made, since a squash or a rebase leaves the head out of the base branch. An answer that does not say
 * plainly whether it was merged is refused, so that it never passes for one that was not.
 */
private Json standing(const Json pull, string repository, long number)
{
    const state = at(pull, "state"), merged = at(pull, "merged"), head = at(at(pull, "head"), "sha"), mergedAt = time(at(pull, "merged_at"));
    if (idOf(at(pull, "number")) != number.to!string || idOf(at(at(at(pull, "base"), "repo"), "id")) != repository || !isCommit(head)
        || (state != Json("open") && state != Json("closed")) || merged.type != Json.Type.bool_ || (merged.get!bool ? mergedAt.type != Json.Type.string : at(pull, "merged_at").type != Json.Type.null_)
        || (merged.get!bool && state == Json("open"))) unreadable();
    auto told = Json(["number": Json(number), "url": web(at(pull, "html_url")), "state": merged.get!bool ? Json("merged") : cast() state, "draft": Json(at(pull, "draft") == Json(true)),
        "head_sha": cast() head, "head_branch": text(at(at(pull, "head"), "ref")), "base": text(at(at(pull, "base"), "ref"))]);
    if (merged.get!bool)
    {
        // An open pull request has such a commit too, of a merge GitHub only tried.
        told["merge_commit"] = isCommit(at(pull, "merge_commit_sha")) ? cast() at(pull, "merge_commit_sha") : Json(null);
        told["merged_at"] = cast() mergedAt;
        told["merged_by"] = text(at(at(pull, "merged_by"), "login"), 60);
    }
    else if (state == Json("closed")) told["closed_at"] = time(at(pull, "closed_at"));
    return told;
}

// How much is given of a description, of the changes to one file among others, of those to a file asked for alone, and of all on a page.
private enum BODY = 16_000, PATCH = 6_000, WHOLE_PATCH = 100_000, PAGE_PATCHES = 60_000;

// A text of several lines as it is, with a word where it is cut.
private Json prose(const Json j, size_t limit)
{
    import std.utf : stride;

    if (j.type != Json.Type.string) return Json(null);
    const whole = j.get!string;
    if (whole.length <= limit) return Json(whole);
    size_t end;
    while (end + whole.stride(end) <= limit) end += whole.stride(end);
    return Json(whole[0 .. end] ~ "\n[… cut: " ~ end.to!string ~ " of " ~ whole.length.to!string ~ " bytes shown]");
}

/**
 * One pull request of a repository: what it says of itself and how it stands, one page of what it changes, or one
 * page of its commits.
 *
 * GitHub gives changes and commits as they are at the moment, and does not say of which revisions. So the pull
 * request is read once more after them. When its head or its base moved in between, all is read again, and refused
 * if one moved again: a push to the base can take a commit out of what the pull request changes.
 */
Json shown(GitHubApi api, string path, string repository, PullQuery q, MonoTime until)
{
    const base = path ~ "/pulls/" ~ q.number.to!string;
    foreach (attempt; 0 .. 2)
    {
        const pull = get(api, base, until, PULLS).body;
        auto result = shownOf(api, base, pull, repository, q, until);
        if (q.view != PullView.details)
        {
            const after = get(api, base, until, PULLS).body;
            static bool same(const Json a, const Json b, string end) => at(at(a, end), "sha") == at(at(b, end), "sha") && at(at(a, end), "ref") == at(at(b, end), "ref");
            if (!same(pull, after, "head") || !same(pull, after, "base")) continue;
        }
        const given = result;
        if (q.file.length && given["files"].type != Json.Type.array)
            throw new Unavailable("The pull request does not change " ~ q.file ~ ". List what it changes without naming a file.");
        return result;
    }
    throw new Unavailable("The pull request or its base was pushed to while it was being read. Ask again.");
}

private Json shownOf(GitHubApi api, string base, const Json pull, string repository, PullQuery q, MonoTime until)
{
    auto result = Json(["pull_request": standing(pull, repository, q.number)]);
    static Json changes(const Json f, size_t limit)
    {
        auto said = Json(["path": text(at(f, "filename"), 1000), "status": text(at(f, "status"), 40), "additions": count(at(f, "additions")), "deletions": count(at(f, "deletions"))]);
        if (at(f, "previous_filename").type == Json.Type.string) said["was"] = text(at(f, "previous_filename"), 1000);
        // GitHub gives no patch of a binary file, nor of one that changed very much.
        if (at(f, "patch").type != Json.Type.string) said["note"] = "GitHub gives no diff of this file: it is binary, only renamed, or changed too much.";
        else if (limit) said["patch"] = prose(at(f, "patch"), limit);
        else said["note"] = "Left out for length. Name this file to read its changes.";
        return said;
    }

    final switch (q.view)
    {
    case PullView.details:
        auto told = result["pull_request"];
        told["title"] = text(at(pull, "title"), 1000);
        told["author"] = text(at(at(pull, "user"), "login"), 60);
        told["body"] = prose(at(pull, "body"), BODY);
        foreach (key; ["commits", "changed_files", "additions", "deletions"]) told[key] = count(at(pull, key));
        told["mergeable"] = at(pull, "mergeable").type == Json.Type.bool_ ? cast() at(pull, "mergeable") : Json(null);
        foreach (key; ["created_at", "updated_at"]) told[key] = time(at(pull, key));
        Json[] labels, asked;
        if (at(pull, "labels").type == Json.Type.array) foreach (l; at(pull, "labels")) labels ~= text(at(l, "name"), 60);
        if (at(pull, "requested_reviewers").type == Json.Type.array) foreach (r; at(pull, "requested_reviewers")) asked ~= text(at(r, "login"), 60);
        told["labels"] = Json(labels);
        told["requested_reviewers"] = Json(asked);
        return result;
    case PullView.files:
        if (q.file.length)
        {
            // GitHub lists at most 3000 files of a pull request, and cannot be asked for one.
            foreach (page; 1 .. 31)
            {
                const read = get(api, base ~ "/files?" ~ paging(100, page), until, PULLS);
                if (read.body.type != Json.Type.array) unreadable();
                foreach (f; read.body)
                    if (at(f, "filename") == Json(q.file) || at(f, "previous_filename") == Json(q.file))
                    {
                        result["files"] = Json([changes(f, WHOLE_PATCH)]);
                        return result;
                    }
                if (!read.more) break;
            }
            return result;
        }
        const read = get(api, base ~ "/files?" ~ paging(q.perPage, q.page), until, PULLS);
        if (read.body.type != Json.Type.array || read.body.length > q.perPage) unreadable();
        Json[] files;
        size_t given;
        foreach (f; read.body)
        {
            files ~= changes(f, given < PAGE_PATCHES ? PATCH : 0);
            if (files[$ - 1]["patch"].type == Json.Type.string) given += files[$ - 1]["patch"].get!string.length;
        }
        result["page"] = q.page;
        result["next_page"] = read.more ? Json(q.page + 1) : Json(null);
        result["files"] = Json(files);
        return result;
    case PullView.commits:
        const read = get(api, base ~ "/commits?" ~ paging(q.perPage, q.page), until, PULLS);
        if (read.body.type != Json.Type.array || read.body.length > q.perPage) unreadable();
        Json[] commits;
        foreach (raw; read.body)
        {
            if (!isCommit(at(raw, "sha"))) unreadable();
            const c = at(raw, "commit");
            commits ~= Json(["sha": cast() at(raw, "sha"), "message": prose(at(c, "message"), 4000), "author": text(at(at(c, "author"), "name"), 100), "date": time(at(at(c, "author"), "date"))]);
        }
        result["page"] = q.page;
        result["next_page"] = read.more ? Json(q.page + 1) : Json(null);
        result["commits"] = Json(commits);
        return result;
    }
}

/// One page of a repository's workflow runs; those of a pull request come with how it stands.
Json runs(GitHubApi api, string path, string repository, RunQuery q, MonoTime until)
{
    import std.uri : encodeComponent;

    auto result = Json.emptyObject;
    string sha = q.sha;
    if (q.pr)
    {
        result["pull_request"] = standing(get(api, path ~ "/pulls/" ~ q.pr.to!string, until, PULLS).body, repository, q.pr);
        sha = result["pull_request"]["head_sha"].get!string;
    }
    string params = paging(q.perPage, q.page);
    if (sha.length) params ~= "&head_sha=" ~ sha;
    if (q.branch.length) params ~= "&branch=" ~ encodeComponent(q.branch);
    if (q.status.length) params ~= "&status=" ~ encodeComponent(q.status);
    const read = get(api, path ~ (q.workflow.length ? "/actions/workflows/" ~ encodeComponent(q.workflow) ~ "/runs" : "/actions/runs") ~ "?" ~ params, until, ACTIONS);
    const listed = at(read.body, "workflow_runs");
    if (listed.type != Json.Type.array || listed.length > q.perPage) unreadable();
    Json[] runs;
    foreach (run; listed)
    {
        if (!isCommit(at(run, "head_sha")) || (sha.length && at(run, "head_sha").get!string != sha)) unreadable();
        if (at(at(run, "repository"), "id").type != Json.Type.undefined && idOf(at(at(run, "repository"), "id")) != repository) unreadable();
        runs ~= Json(["run_id": Json(required(at(run, "id"))), "workflow": text(at(run, "name")), "workflow_path": text(at(run, "path")), "workflow_id": count(at(run, "workflow_id")),
            "event": text(at(run, "event"), 60), "status": text(at(run, "status"), 40), "conclusion": text(at(run, "conclusion"), 40), "head_sha": at(run, "head_sha"),
            "head_branch": text(at(run, "head_branch")), "run_number": count(at(run, "run_number")), "run_attempt": count(at(run, "run_attempt")),
            "created_at": time(at(run, "created_at")), "updated_at": time(at(run, "updated_at")), "url": web(at(run, "html_url"))]);
    }
    if (sha.length) result["resolved_sha"] = sha;
    result["total_count"] = count(at(read.body, "total_count"));
    result["page"] = q.page;
    result["next_page"] = read.more ? Json(q.page + 1) : Json(null);
    result["runs"] = Json(runs);
    return result;
}

/// One page of what a repository's workflow runs kept.
Json artifacts(GitHubApi api, string path, string repository, ArtifactQuery q, MonoTime until)
{
    import std.uri : encodeComponent;

    string params = paging(q.perPage, q.page);
    if (q.name.length) params ~= "&name=" ~ encodeComponent(q.name);
    const read = get(api, path ~ (q.run ? "/actions/runs/" ~ q.run.to!string ~ "/artifacts" : "/actions/artifacts") ~ "?" ~ params, until, ACTIONS);
    const listed = at(read.body, "artifacts");
    if (listed.type != Json.Type.array || listed.length > q.perPage) unreadable();
    Json[] found;
    foreach (raw; listed)
    {
        const run = at(raw, "workflow_run");
        if (at(run, "repository_id").type != Json.Type.undefined && idOf(at(run, "repository_id")) != repository) unreadable();
        if (q.run && at(run, "id").type != Json.Type.undefined && idOf(at(run, "id")) != q.run.to!string) unreadable();
        found ~= Json(["artifact_id": Json(required(at(raw, "id"))), "name": text(at(raw, "name")), "size_bytes": count(at(raw, "size_in_bytes")),
            "expired": Json(at(raw, "expired") == Json(true)), "created_at": time(at(raw, "created_at")), "expires_at": time(at(raw, "expires_at")),
            "digest": text(at(raw, "digest"), 100), "run_id": idOf(at(run, "id")).length ? at(run, "id") : Json(null),
            "head_sha": isCommit(at(run, "head_sha")) ? at(run, "head_sha") : Json(null), "head_branch": text(at(run, "head_branch"))]);
    }
    return Json(["total_count": count(at(read.body, "total_count")), "page": Json(q.page), "next_page": read.more ? Json(q.page + 1) : Json(null), "artifacts": Json(found)]);
}

// A name a workflow gives, which can carry what a variable held: masked whole, before it is cut to length.
private Json named(const Json j)
{
    import headcount.forge.joblog : maskSecrets;

    const whole = text(j, size_t.max);
    return whole.type == Json.Type.string ? text(Json(maskSecrets(whole.get!string))) : whole;
}

// One job as it is listed. It must be of the run asked about, and of the attempt when one was named.
private Json jobOf(const Json raw, long run, long attempt)
{
    if (at(raw, "run_id") != Json(run) || (attempt && at(raw, "run_attempt") != Json(attempt))) unreadable();
    Json[] steps;
    if (at(raw, "steps").type == Json.Type.array)
        foreach (s; at(raw, "steps"))
            steps ~= Json(["step": count(at(s, "number")), "name": named(at(s, "name")), "status": text(at(s, "status"), 40), "conclusion": text(at(s, "conclusion"), 40)]);
    return Json(["job_id": Json(required(at(raw, "id"))), "name": named(at(raw, "name")), "run_attempt": count(at(raw, "run_attempt")), "status": text(at(raw, "status"), 40),
        "conclusion": text(at(raw, "conclusion"), 40), "started_at": time(at(raw, "started_at")), "completed_at": time(at(raw, "completed_at")), "url": web(at(raw, "html_url")),
        "steps": Json(steps)]);
}

/// One page of the jobs of a workflow run, with their steps.
Json jobs(GitHubApi api, string path, JobQuery q, MonoTime until)
{
    const read = get(api, path ~ "/actions/runs/" ~ q.run.to!string ~ (q.attempt ? "/attempts/" ~ q.attempt.to!string : "") ~ "/jobs?" ~ paging(q.perPage, q.page), until, ACTIONS);
    const listed = at(read.body, "jobs");
    if (listed.type != Json.Type.array || listed.length > q.perPage) unreadable();
    Json[] found;
    foreach (raw; listed) found ~= jobOf(raw, q.run, q.attempt);
    return Json(["run_id": Json(q.run), "total_count": count(at(read.body, "total_count")), "page": Json(q.page), "next_page": read.more ? Json(q.page + 1) : Json(null),
        "jobs": Json(found)]);
}

/// The most of a log that is read.
enum LOG_LIMIT = 64 * 1024 * 1024;

/**
 * The part of one job's log that was asked for: from a line on, or of a step up to the last error reported in
 * it, that step being the first to fail unless one is named. A log tells no steps apart, so a step's lines are
 * those of its time. Where that finds none, the last error of the whole log is shown and that is said.
 */
Json jobLog(GitHubApi api, string path, LogQuery q, MonoTime until)
{
    import std.algorithm : min;

    import headcount.forge.joblog : LogPart, LogReader;

    static class Enough : Exception
    {
        this()
        {
            super("enough");
        }
    }

    const raw = get(api, path ~ "/actions/jobs/" ~ q.job.to!string, until, ACTIONS).body;
    if (at(raw, "id") != Json(q.job)) unreadable();
    if (at(raw, "run_id") != Json(q.run)) throw new Unavailable("Job " ~ q.job.to!string ~ " is not of run " ~ q.run.to!string ~ ". List the run's jobs with forge_ci_runs(run=" ~ q.run.to!string ~ ").");
    if (q.attempt && at(raw, "run_attempt") != Json(q.attempt))
        throw new Unavailable("Job " ~ q.job.to!string ~ " is of another attempt of the run. List the jobs of attempt " ~ q.attempt.to!string ~ " with forge_ci_runs(run=" ~ q.run.to!string ~ ", attempt=" ~ q.attempt.to!string ~ ").");
    auto job = jobOf(raw, q.run, q.attempt);
    if (at(raw, "status") != Json("completed"))
        throw new Unavailable("The job has not finished (" ~ (job["status"].type == Json.Type.string ? job["status"].get!string : "unknown") ~ "). GitHub gives its log once it has.");

    LogPart part = {line: q.line, lines: cast(size_t) q.lines};
    Json step = null;
    if (!q.line && at(raw, "steps").type == Json.Type.array)
    {
        Json chosen;
        foreach (s; at(raw, "steps"))
            if (q.step ? at(s, "number") == Json(q.step) : at(s, "conclusion") == Json("failure") || at(s, "conclusion") == Json("timed_out"))
            {
                chosen = cast() s;
                break;
            }
        if (chosen.type == Json.Type.object)
        {
            static string moment(const Json j) => time(j).type == Json.Type.string ? j.get!string : null;
            part.from = moment(at(chosen, "started_at"));
            part.to = moment(at(chosen, "completed_at"));
            step = Json(["step": count(at(chosen, "number")), "name": named(at(chosen, "name")), "conclusion": text(at(chosen, "conclusion"), 40)]);
        }
    }
    if (q.step && step.type != Json.Type.object) throw new Unavailable("The job has no step " ~ q.step.to!string ~ ". forge_ci_runs(run=" ~ q.run.to!string ~ ") lists its steps.");

    auto reader = LogReader(part);
    size_t size;
    bool whole = true;
    try follow(api, GITHUB_API ~ path ~ "/actions/jobs/" ~ q.job.to!string ~ "/logs", "application/vnd.github+json", until, (const Answer a) {}, (const(ubyte)[] bytes) {
        const some = bytes[0 .. min($, LOG_LIMIT - size)];
        reader.put(some);
        size += some.length;
        if (some.length < bytes.length) throw new Enough;
        left(until);
    }, (const Answer a) => a.status == 404 || a.status == 410 ? new Unavailable("GitHub no longer keeps this job's log: it has expired or was deleted.") : refused(a, ACTIONS));
    catch (Enough) whole = false;

    const e = reader.done();
    // What is left out is said, since a cut log looks like one that ends there.
    string[] notes;
    if (!e.first) notes ~= q.line ? "The log has only " ~ e.total.to!string ~ " lines." : "The log is empty.";
    else if (!q.line)
    {
        if (step.type == Json.Type.object && !e.placed) notes ~= "No line of the log is of the step's time, so this is from the whole log.";
        notes ~= e.error ? "It ends at the last error reported" ~ (e.placed ? " in the step." : ".") : "No error was reported there, so it ends where the " ~ (e.placed ? "step" : "log") ~ " does.";
    }
    if (e.earlier) notes ~= "More of it comes before. Use from_line to read there.";
    if (!whole) notes ~= "Serve read only the first " ~ (LOG_LIMIT / 1024 / 1024).to!string ~ " MB of the log, and the rest may matter.";
    notes ~= "What looks like a secret is masked, though not every secret can be known for one.";
    job.remove("steps");
    return Json(["run_id": Json(q.run), "job": job, "step": step, "first_line": e.first ? Json(e.first) : Json(null), "last_line": e.last ? Json(e.last) : Json(null),
        "total_lines": Json(e.total), "log_complete": Json(whole), "note": Json(notes.join(" ")), "log": Json(e.text)]);
}

/// A repository's releases with what they carry, one release by its tag, or one page of what a release carries.
Json releases(GitHubApi api, string path, ReleaseQuery q, MonoTime until)
{
    import std.uri : encodeComponent;

    static Json asset(Json raw) => Json(["asset_id": Json(required(at(raw, "id"))), "name": text(at(raw, "name")), "size_bytes": count(at(raw, "size")),
        "content_type": text(at(raw, "content_type"), 100), "state": text(at(raw, "state"), 40), "updated_at": time(at(raw, "updated_at"))]);
    if (q.release)
    {
        const read = get(api, path ~ "/releases/" ~ q.release.to!string ~ "/assets?" ~ paging(q.perPage, q.page), until, CONTENTS);
        if (read.body.type != Json.Type.array || read.body.length > q.perPage) unreadable();
        Json[] assets;
        foreach (raw; read.body) assets ~= asset(raw);
        return Json(["release_id": Json(q.release), "page": Json(q.page), "next_page": read.more ? Json(q.page + 1) : Json(null), "assets": Json(assets)]);
    }
    const read = q.tag.length ? get(api, path ~ "/releases/tags/" ~ encodeComponent(q.tag), until, CONTENTS) : get(api, path ~ "/releases?" ~ paging(q.perPage, q.page), until, CONTENTS);
    const list = q.tag.length ? Json([cast() read.body]) : cast() read.body;
    if (list.type != Json.Type.array || list.length > q.perPage) unreadable();
    Json[] found;
    foreach (raw; list)
    {
        const id = required(at(raw, "id"));
        Json[] assets;
        size_t carried;
        if (at(raw, "assets").type == Json.Type.array)
            foreach (a; at(raw, "assets"))
                if (carried++ < RELEASE_ASSETS) assets ~= asset(a);
        auto release = Json(["release_id": Json(id), "tag": text(at(raw, "tag_name")), "name": text(at(raw, "name")), "draft": Json(at(raw, "draft") == Json(true)),
            "prerelease": Json(at(raw, "prerelease") == Json(true)), "target": text(at(raw, "target_commitish")), "published_at": time(at(raw, "published_at")),
            "url": web(at(raw, "html_url")), "assets": Json(assets)]);
        // Those listed are two pages of fifty, so the rest begin on the third.
        if (carried > RELEASE_ASSETS) release["more_assets"] = Json(["release": Json(id), "per_page": Json(50), "page": Json(RELEASE_ASSETS / 50 + 1)]);
        found ~= release;
    }
    if (q.tag.length) return Json(["release": found[0]]);
    return Json(["page": Json(q.page), "next_page": read.more ? Json(q.page + 1) : Json(null), "releases": Json(found)]);
}

/**
 * Describe the file, then ask for its bytes. GitHub sends a release's file itself or sends the request on; a
 * kept file of a run is always sent on, and one that has expired is gone. Each such step is followed with no
 * credential, and only to approved storage.
 */
void download(GitHubApi api, string path, string repository, DownloadKind kind, long id, MonoTime until, scope void delegate(const Download) begin,
    scope void delegate(const(ubyte)[]) part)
{
    const kept = kind == DownloadKind.artifact, permission = kept ? ACTIONS : CONTENTS, name = cast(string) kind;
    if (id <= 0) throw new Unavailable("Give a numeric " ~ name ~ " ID.");
    const about = get(api, path ~ (kept ? "/actions/artifacts/" : "/releases/assets/") ~ id.to!string, until, permission).body;
    if (idOf(at(about, "id")) != id.to!string) unreadable();
    if (kept && at(at(about, "workflow_run"), "repository_id").type != Json.Type.undefined && idOf(at(at(about, "workflow_run"), "repository_id")) != repository) unreadable();
    if (kept && at(about, "expired") == Json(true)) throw new Unavailable("The artifact has expired; GitHub no longer keeps it.");
    Download file = {name: text(at(about, "name")).type == Json.Type.string ? text(at(about, "name")).get!string : name};
    const size = count(at(about, kept ? "size_in_bytes" : "size"));
    if (size.type == Json.Type.int_) file.size = size.get!long;

    follow(api, GITHUB_API ~ path ~ (kept ? "/actions/artifacts/" ~ id.to!string ~ "/zip" : "/releases/assets/" ~ id.to!string),
        kept ? "application/vnd.github+json" : "application/octet-stream", until, (const Answer a) {
        const announced = a.header("content-length");
        if (!announced.matchFirst(ctRegex!`^\d{1,15}$`).empty) file.length = announced.to!long;
        begin(file);
    }, part, (const Answer a) => refused(a, permission));
}

// Ask the API for bytes it may keep elsewhere, and take them where it sends the request on to. Only the API is told who asks, and only approved storage is followed to.
private void follow(GitHubApi api, string next, string accept, MonoTime until, scope void delegate(const Answer) begin, scope void delegate(const(ubyte)[]) part,
    scope Unavailable delegate(const Answer) refusal)
{
    for (int hop = 0;; hop++)
    {
        Answer head;
        bool came;
        api.stream(next, hop == 0, hop == 0 ? accept : "*/*", left(until), (const Answer a) {
            head = cast() a;
            if (a.status != 200) return false;
            begin(a);
            return came = true;
        }, part);
        if (came) return;
        const location = head.header("location");
        if (![301, 302, 303, 307, 308].canFind(head.status) || !location.length)
        {
            if (hop == 0) throw refusal(head);
            throw new Unavailable("The storage host refused the download (" ~ head.status.to!string ~ "). The signed link may have expired; request the download again.");
        }
        if (hop >= HOPS) throw new Unavailable("GitHub redirected the download too many times.");
        if (!location.startsWith("https://") && !location.startsWith("http://") && !location.startsWith("/"))
            throw new Unavailable("GitHub redirected the download to an unreadable location.");
        // A location given from the root is on the host that gave it.
        next = location.startsWith("/") ? originOf(next) ~ location : location;
        if (!approvedStorage(next))
            throw new Unavailable("GitHub redirected the download to " ~ (next.startsWith("https://") ? "an unapproved storage host" : "a non-HTTPS location") ~ ", so Serve did not follow it.");
    }
}

private string originOf(string url)
{
    import std.string : indexOf;

    const rest = url["https://".length .. $];
    const end = rest.indexOf('/');
    return end < 0 ? url : url[0 .. "https://".length + end];
}

unittest
{
    assert(approvedStorage("https://objects.githubusercontent.com/x?sig=1") && approvedStorage("https://pipelines.actions.githubusercontent.com:443/a"));
    assert(approvedStorage("https://productionresults.blob.core.windows.net/a") && approvedStorage("https://github-production-release-asset-2e65be.s3.amazonaws.com/a"));
    assert(approvedStorage("https://github-production-x.s3.us-east-1.amazonaws.com/a"));
    assert(!approvedStorage("http://objects.githubusercontent.com/x") && !approvedStorage("https://objects.githubusercontent.com:8443/x"));
    assert(!approvedStorage("https://user@objects.githubusercontent.com/x") && !approvedStorage("https://objects.githubusercontent.com.evil.test/x"));
    assert(!approvedStorage("https://evil.test/objects.githubusercontent.com") && !approvedStorage("https://api.github.com/x"));
    assert(text(Json("a\n\tb" ~ "\U0001F600" ~ "c"), 4) == Json("a b") && text(Json(3)).type == Json.Type.null_ && originOf("https://a.test/b/c") == "https://a.test");
}

unittest
{
    import core.time : minutes;
    import std.array : replicate;
    import std.exception : collectExceptionMsg;
    import std.range : iota;

    import headcount.forge.http : Ask, TestWire;

    Answer[string] canned;
    auto wire = new TestWire;
    wire.answer = (Ask a) {
        auto known = a.url[GITHUB_API.length .. $] in canned;
        return known is null ? Answer(404, null, "{}") : *known;
    };
    auto api = new GitHubApi(wire, "ghp_x");
    const until = MonoTime.currTime + 1.minutes;

    // What runs kept: of one run, by name; a file said to be of another repository or another run is not believed.
    canned["/repos/acme/app/actions/runs/77/artifacts?per_page=20&page=1&name=build%20logs"] = Answer(200, null, `{"total_count":1,"artifacts":[{"id":9,"name":"build logs","size_in_bytes":12,`
        ~ `"expired":false,"created_at":"2026-12-22T00:00:00Z","expires_at":"2027-03-22T00:00:00Z","digest":"sha256:ab","workflow_run":{"id":77,"repository_id":501,`
        ~ `"head_sha":"0123456789abcdef0123456789abcdef01234567","head_branch":"main"}}]}`);
    auto kept = artifacts(api, "/repos/acme/app", "501", ArtifactQuery(77, "build logs"), until);
    assert(kept["artifacts"][0]["artifact_id"] == 9 && kept["artifacts"][0]["run_id"] == 77 && kept["artifacts"][0]["size_bytes"] == 12 && kept["next_page"].type == Json.Type.null_);
    assert(collectExceptionMsg(artifacts(api, "/repos/acme/app", "502", ArtifactQuery(77, "build logs"), until)) == "GitHub returned an unreadable answer.");

    // A pull request: what it says, what it changes, and its commits. Long changes are cut, and said to be; those of one file are given alone.
    enum HEAD = "0123456789abcdef0123456789abcdef01234567", PULL = "/repos/acme/app/pulls/4";
    canned[PULL] = Answer(200, null, `{"number":4,"html_url":"https://github.com/acme/app/pull/4","title":"Say more","body":"First.\n\nSecond.","user":{"login":"octo"},"state":"open","merged":false,`
        ~ `"merged_at":null,"draft":true,"mergeable":true,"commits":1,"changed_files":3,"additions":9,"deletions":2,"labels":[{"name":"bug"}],"head":{"sha":"` ~ HEAD ~ `","ref":"ada/app"},`
        ~ `"base":{"ref":"main","sha":"` ~ HEAD ~ `","repo":{"id":501}}}`);
    canned[PULL ~ "/files?per_page=20&page=1"] = canned[PULL ~ "/files?per_page=100&page=1"] = Answer(200, null, `[{"filename":"a.d","status":"modified","additions":1,"deletions":1,"patch":"@@ -1 +1 @@\n-a\n+b"},`
        ~ `{"filename":"b.d","previous_filename":"c.d","status":"renamed","additions":8,"deletions":1,"patch":"` ~ "x".replicate(PATCH + 1) ~ `"},{"filename":"d.png","status":"added","additions":0,"deletions":0}]`);
    canned[PULL ~ "/commits?per_page=20&page=1"] = Answer(200, null, `[{"sha":"` ~ HEAD ~ `","commit":{"message":"Say more\n\nMuch more.","author":{"name":"Octo","date":"2026-12-22T00:00:00Z"}}}]`);
    Json pull(PullQuery q) => shown(api, "/repos/acme/app", "501", q, until);
    const about = pull(PullQuery(4))["pull_request"];
    assert(about["title"] == "Say more" && about["body"] == "First.\n\nSecond." && about["author"] == "octo" && about["state"] == "open" && about["changed_files"] == 3 && about["labels"][0] == "bug");
    const changed = pull(PullQuery(4, PullView.files))["files"];
    assert(changed.length == 3 && changed[0]["patch"] == "@@ -1 +1 @@\n-a\n+b" && changed[1]["was"] == "c.d" && changed[1]["patch"].get!string.canFind("[… cut: 6000 of 6001") && changed[2]["note"].type == Json.Type.string);
    assert(pull(PullQuery(4, PullView.files, "b.d"))["files"][0]["patch"].get!string.length == PATCH + 1);
    assert(collectExceptionMsg(pull(PullQuery(4, PullView.files, "z.d"))).startsWith("The pull request does not change z.d."));
    assert(pull(PullQuery(4, PullView.commits))["commits"][0]["message"] == "Say more\n\nMuch more.");
    assert(collectExceptionMsg(shown(api, "/repos/acme/app", "502", PullQuery(4), until)) == "GitHub returned an unreadable answer.");

    // One pushed to while its changes are read is read again, so that what is given is of the head given with it.
    import std.array : replace;

    enum LATER = "89abcdef0123456789abcdef0123456789abcdef";
    size_t reads, pushes;
    auto still = wire.answer;
    wire.answer = (Ask a) {
        const answer = still(a);
        if (a.url[GITHUB_API.length .. $] == PULL) return Answer(200, null, reads++ < pushes ? answer.body : answer.body.replace(HEAD, LATER));
        return a.url.canFind("/files?") && reads > pushes ? Answer(200, null, answer.body.replace("a.d", "later.d")) : Answer(answer.status, null, answer.body);
    };
    pushes = 1;
    const moved = pull(PullQuery(4, PullView.files));
    assert(moved["pull_request"]["head_sha"] == LATER && moved["files"][0]["path"] == "later.d" && reads == 4, moved.toString);
    // Even a file that it seemed not to change.
    reads = 0;
    assert(pull(PullQuery(4, PullView.files, "later.d"))["pull_request"]["head_sha"] == LATER && reads == 4);
    // One that never stands still is refused, and not given as what it is no longer.
    wire.answer = (Ask a) {
        const answer = still(a);
        return Answer(answer.status, null, a.url[GITHUB_API.length .. $] == PULL && reads++ % 2 ? answer.body.replace(HEAD, LATER) : answer.body);
    };
    foreach (view; [PullView.files, PullView.commits])
        assert(collectExceptionMsg(pull(PullQuery(4, view))) == "The pull request or its base was pushed to while it was being read. Ask again.");
    // So is one whose base was pushed to: its head is the same, and what it changes may not be.
    enum BASE = `"base":{"ref":"main","sha":"`;
    reads = 0;
    wire.answer = (Ask a) {
        const answer = still(a);
        if (a.url[GITHUB_API.length .. $] == PULL) return Answer(200, null, reads++ ? answer.body.replace(BASE ~ HEAD, BASE ~ LATER) : answer.body);
        return a.url.canFind("/commits?") && reads == 1 ? Answer(200, null, answer.body.replace("Much more.", "Merged since.")) : Answer(answer.status, null, answer.body);
    };
    assert(pull(PullQuery(4, PullView.commits))["commits"][0]["message"] == "Say more\n\nMuch more." && reads == 4);
    wire.answer = still;

    // Releases: each with its first hundred files and how the rest are read; one by its tag; the files of one, page by page.
    string many;
    foreach (i; iota(1, 102)) many ~= (i > 1 ? "," : "") ~ `{"id":` ~ i.to!string ~ `,"name":"f","size":1}`;
    const release = `{"id":3,"tag_name":"v1","name":"One","draft":false,"prerelease":true,"target_commitish":"main","published_at":"2026-12-01T00:00:00Z",`
        ~ `"html_url":"https://github.com/acme/app/releases/tag/v1","assets":[` ~ many ~ `]}`;
    canned["/repos/acme/app/releases?per_page=20&page=1"] = Answer(200, ["link": `<https://api.github.com/x>; rel="next"`], "[" ~ release ~ "]");
    canned["/repos/acme/app/releases/tags/v1"] = Answer(200, null, release);
    canned["/repos/acme/app/releases/3/assets?per_page=50&page=3"] = Answer(200, null, `[{"id":101,"name":"last","size":7,"content_type":"application/zip","state":"uploaded"}]`);
    auto all = releases(api, "/repos/acme/app", ReleaseQuery.init, until);
    assert(all["next_page"] == 2 && all["releases"][0]["assets"].length == 100 && all["releases"][0]["prerelease"] == true && all["releases"][0]["url"].get!string.startsWith(WEB));
    assert(all["releases"][0]["more_assets"] == Json(["release": Json(3), "per_page": Json(50), "page": Json(3)]));
    assert(releases(api, "/repos/acme/app", ReleaseQuery("v1"), until)["release"]["tag"] == "v1");
    assert(releases(api, "/repos/acme/app", ReleaseQuery(null, 3, 3, 50), until)["assets"][0]["asset_id"] == 101);

    // What GitHub refuses with says which permission to look at; a limit says to come back.
    canned["/repos/acme/app/actions/artifacts?per_page=20&page=1"] = Answer(403, null, "{}");
    assert(collectExceptionMsg(artifacts(api, "/repos/acme/app", "501", ArtifactQuery.init, until))
        == "GitHub denied access (403). Check that the company's forge account has Actions: Read on this repository.");
    canned["/repos/acme/app/actions/artifacts?per_page=20&page=1"] = Answer(403, ["retry-after": "30"], "{}");
    assert(collectExceptionMsg(artifacts(api, "/repos/acme/app", "501", ArtifactQuery.init, until)) == "GitHub rate limited this read. Try again later.");
    // An expired file is gone, and time that has run out is not spent on asking.
    canned["/repos/acme/app/actions/artifacts/9"] = Answer(200, null, `{"id":9,"name":"x","expired":true}`);
    assert(collectExceptionMsg(download(api, "/repos/acme/app", "501", DownloadKind.artifact, 9, until, (const Download d) {}, (const(ubyte)[] part) {}))
        == "The artifact has expired; GitHub no longer keeps it.");
    assert(collectExceptionMsg(artifacts(api, "/repos/acme/app", "501", ArtifactQuery.init, MonoTime.currTime)) == "The forge took too long to answer.");
}

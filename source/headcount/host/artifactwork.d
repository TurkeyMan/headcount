/**
 * The readings and fetches agents queued of their repositories' builds, done by the host.
 *
 * Each piece of work has a thread of its own, since all of it is waiting for a forge. Lists and fetches have
 * separate slots, so that a long fetch never keeps a list waiting. The company is reached only through the
 * host's mailbox. A fetch streams into a file in the server's own folder, within limits of size and time,
 * and is given a name in its caller's session home only if the caller still has the repository and a live
 * session at that moment.
 */
module headcount.host.artifactwork;

import core.atomic : atomicLoad, atomicStore;
import core.time : Duration, minutes, MonoTime, seconds;
import std.conv : to;
import std.path : buildPath;

import vibe.data.json : Json;

import headcount.background : background;
import headcount.company : Company;
import headcount.company.forgeartifacts : ArtifactOp, MAX_PAGE, Queued, READ_WITHIN, READS_AT_ONCE;
import headcount.company.types : fail, HeadcountError;
import headcount.forge.repository : ArtifactQuery, Download, DownloadKind, JobQuery, LogQuery, PullQuery, PullView, ReleaseQuery, Repository, RunQuery, TookTooLong, Unavailable;
import headcount.host.downloads : downloadFolder, downloadName, FileId, identity, place, placed, stagingFolder;
import headcount.host.mailbox : Mailbox;

/// The bounds this work is kept within.
struct ArtifactLimits
{
    long maxBytes = 2L * 1024 * 1024 * 1024; /// the largest file fetched
    Duration download = 15.minutes; /// the longest a fetch may take, from asking the forge to the file being in place
    Duration read = READ_WITHIN; /// the longest a list may take
    size_t reads = READS_AT_ONCE, downloads = 2; /// how many of each are under way at once
}

final class ArtifactWork
{
    private Company company;
    private Mailbox mail;
    private void delegate(string) log;
    private shared bool stopped;

    // The work under way, and whether each is a fetch. The host's thread alone reads and changes it.
    private bool[long] underWay;

    ArtifactLimits limits;

    this(Company company, Mailbox mail, void delegate(string) log)
    {
        this.company = company;
        this.mail = mail;
        this.log = log;
    }

    /// Whether any work is under way.
    bool busy() const => underWay.length > 0;

    /// Start nothing more. What is under way is dropped when it comes back: it stays queued, and is done again after a restart.
    void stop()
    {
        atomicStore(stopped, true);
    }

    private bool isStopped() => atomicLoad(stopped);

    /// Start the waiting work that has a free slot. Called every pass of the host.
    void pass()
    {
        import std.algorithm : count;

        if (isStopped) return;
        // A head reading whose call has gone is dropped before anything starts, one already done among them.
        company.forgeArtifacts.expire();
        if (!company.forgeArtifacts.any()) return;
        foreach (fetching; [false, true])
        {
            const running = underWay.byValue.count(fetching), most = fetching ? limits.downloads : limits.reads;
            if (running >= most) continue;
            foreach (q; company.forgeArtifacts.due(fetching, most - running, underWay.keys)) start(q);
        }
    }

    private void start(Queued q)
    {
        underWay[q.id] = q.op == ArtifactOp.download;
        background({
            string result, error;
            try result = run(q).toString;
            catch (Exception e)
            {
                error = cast(HeadcountError) e !is null || cast(Unavailable) e !is null ? e.msg
                    : cast(TookTooLong) e !is null ? "Serve stopped the operation: it took too long." : "Serve could not complete the GitHub read.";
                if (error.length > 1000) error = error[0 .. 1000];
            }
            mail.send({
                underWay.remove(q.id);
                if (!isStopped) company.forgeArtifacts.finish(q, !error.length, error.length ? error : result);
            });
        });
    }

    // ── on a working thread: the company is reached only through `on` ──

    private T on(T)(scope T delegate() job) => mail.get!T(job);

    private Json run(const Queued q)
    {
        const fetching = q.op == ArtifactOp.download;
        auto opening = on(() {
            company.forgeArtifacts.authorize(q, fetching);
            return company.forgeAccounts.opening(q.account, q.repository);
        });
        const until = MonoTime.currTime + (fetching ? limits.download : limits.read);
        auto repository = opening();
        if (fetching) return fetch(q, repository, until);
        static long number(const Json j) => j.type == Json.Type.int_ ? j.get!long : 0;
        static string text(const Json j) => j.type == Json.Type.string ? j.get!string : null;
        const a = q.args;
        if (q.op == ArtifactOp.head)
        {
            import std.string : toLower, toUpper;

            // The repository must still go by the name the pull request was linked under.
            if (repository.name.toLower != text(a["name"])) throw new Unavailable("GitHub returned an unreadable answer.");
            const read = repository.pullHead(number(a["pr"]), until);
            return Json(["number": a["pr"], "head": Json(read.head), "state": Json((cast(string) read.state).toUpper)]);
        }
        import headcount.db : now;

        // What is told can have changed since, a pull request's state above all.
        const asOf = now();
        Json result;
        final switch (q.op)
        {
        case ArtifactOp.runs:
            // What a pull request says is kept among these too: the kinds a database holds are fixed when it is made.
            if (const view = text(a["view"]))
            {
                result = repository.shown(PullQuery(number(a["pr"]), view.to!PullView, text(a["file"]), number(a["page"]), number(a["per_page"])), until);
                break;
            }
            const run = number(a["run"]), attempt = number(a["attempt"]), job = number(a["job"]);
            result = job ? repository.jobLog(LogQuery(run, attempt, job, number(a["step"]), number(a["from_line"]), number(a["lines"])), until)
                : run ? repository.jobs(JobQuery(run, attempt, number(a["page"]), number(a["per_page"])), until)
                : repository.runs(RunQuery(number(a["pr"]), text(a["branch"]), text(a["sha"]), text(a["workflow"]), text(a["status"]), number(a["page"]), number(a["per_page"])), until);
            break;
        case ArtifactOp.artifacts:
            result = repository.artifacts(ArtifactQuery(number(a["run"]), text(a["name"]), number(a["page"]), number(a["per_page"])), until);
            break;
        case ArtifactOp.releases:
            result = repository.releases(ReleaseQuery(text(a["tag"]), number(a["release"]), number(a["page"]), number(a["per_page"])), until);
            break;
        case ArtifactOp.download:
        case ArtifactOp.head:
            assert(0);
        }
        result["read_at"] = asOf;
        if (result["next_page"].type == Json.Type.int_ && result["next_page"].get!long > MAX_PAGE)
        {
            result["next_page"] = null;
            result["page_limit"] = "GitHub has more, past the last page Serve reads (" ~ MAX_PAGE.to!string
                ~ "). Narrow the request, for example by branch, sha, workflow, run or name.";
        }
        return result;
    }

    private Json fetch(const Queued q, Repository repository, MonoTime until)
    {
        import std.algorithm : startsWith;
        import std.digest : toHexString;
        import std.digest.sha : SHA256;
        import std.file : dirEntries, exists, remove, SpanMode;
        import std.path : baseName;
        import std.stdio : File;
        import std.string : toLower;
        import std.uuid : randomUUID;

        const kind = cast(DownloadKind) q.args["kind"].get!string, id = q.args["id"].get!string.to!long;
        const folder = downloadFolder(q.args["home"].get!string);
        const staging = stagingFolder(on(() => company.context.home));
        // A restart in the middle of this fetch left its part of a file, and the fetch begins again.
        foreach (entry; dirEntries(staging, SpanMode.shallow))
            if (baseName(entry.name).startsWith("download-" ~ q.id.to!string ~ "-")) remove(entry.name);
        // Written in the server's own folder, so that neither the writing nor the tidying touches a path an agent can change.
        const temp = buildPath(staging, "download-" ~ q.id.to!string ~ "-" ~ randomUUID().toString[0 .. 12] ~ ".part");
        const max = limits.maxBytes;
        Exception tooLarge() => new HeadcountError("The " ~ cast(string) kind ~ " is larger than Serve's download limit of " ~ max.to!string ~ " bytes.");

        File file;
        Download source;
        long bytes;
        SHA256 hash;
        hash.start();
        scope (exit)
        {
            if (file.isOpen) file.close();
            if (exists(temp)) remove(temp);
        }
        repository.download(kind, id, until, (const Download d) {
            if (d.size > max || d.length > max) throw tooLarge();
            source = cast() d;
            file = File(temp, "wb");
        }, (const(ubyte)[] part) {
            // One that stalls or is stopped is given up here; a file cut short is never put in place.
            if (isStopped) throw new Exception("The host has stopped");
            if (MonoTime.currTime > until) throw new TookTooLong;
            bytes += part.length;
            if (bytes > max) throw tooLarge();
            hash.put(part);
            file.rawWrite(part);
        });
        if (MonoTime.currTime > until) throw new TookTooLong;
        if (source.length >= 0 && bytes != source.length) fail("The download ended early. Request it again.");
        if (kind == DownloadKind.asset && source.size >= 0 && bytes != source.size) fail("The download does not match the asset's size on GitHub. Request it again.");
        file.flush();
        file.sync();
        file.close();
        const staged = identity(temp);
        string[] names;
        foreach (attempt; 1 .. 101) names ~= downloadName(kind, id, source.name, attempt);
        /*
         * The file goes only to a caller who still has the repository and a live session, into the folder that
         * was checked. Taking a link away, changing a role and ending a session are all changes to the company,
         * made on the host's thread; so are this check and the placing, one after the other with nothing between.
         */
        string code;
        const name = on(() => company.db.tx({
            company.forgeArtifacts.authorize(q, true);
            if (isStopped || MonoTime.currTime > until) throw new TookTooLong;
            return place(folder, temp, staged, names, code);
        }));
        const given = placed(name, code);
        auto result = Json(["kind": Json(cast(string) kind), "id": Json(id), "name": Json(source.name), "path": Json(buildPath(folder.dir, given)), "file": Json(given),
            "bytes": Json(bytes), "sha256": Json(toHexString(hash.finish()).idup.toLower)]);
        if (kind == DownloadKind.artifact) result["note"] = "GitHub packs artifacts as a ZIP archive; Serve saved it unopened.";
        return result;
    }
}

unittest
{
    import std.algorithm : canFind, endsWith, startsWith;
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, readText, rmdirRecurse, tempDir;
    import std.typecons : Nullable;

    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.forgeaccounts : Connection, ForgeAccess, Linked = Repository, ProjectLink, TokenOwner;
    import headcount.company.forgeartifacts : ArtifactRead;
    import headcount.company.org : Hire;
    import headcount.company.projects : DefineProject;
    import headcount.company.types;
    import headcount.db : now;
    import headcount.forge.githubapi : GITHUB_API;
    import headcount.forge.http : Answer, Ask, TestWire;
    import headcount.forge.tokens : newTokenRef, TokenStore;
    import headcount.tools : allTools, Caller;
    import headcount.tools.mcp : McpServer;

    enum HEAD = "0123456789abcdef0123456789abcdef01234567", STORE = "https://productionresults.blob.core.windows.net/signed?sig=secret";

    auto company = testCompany();
    scope (exit) company.close();
    const root = buildPath(tempDir, "headcount-artifactwork-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    company.db.context = new CompanyContext(root, "main");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    company.projects.define(DefineProject(by: manu, slug: "store", name: Nullable!string("Store")));
    company.projects.define(DefineProject(by: manu, slug: "other", name: Nullable!string("Other")));
    const role = testPosition(company, "coder", "Coder", PositionId.init, "worker");
    company.db.run("UPDATE positions SET project_id=1 WHERE id=?", role);
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const kept = newTokenRef();
    company.forgeAccounts.tokens = new TokenStore(buildPath(root, "github-credentials"));
    company.forgeAccounts.tokens.put(company.context.id, kept, "ghp_kept");
    company.forgeAccounts.connectToken(manu, Connection(installation: "user:42", credentialRef: kept, repositories: [Linked("acme/app", "501", "main")]), TokenOwner("42", "octo"));
    company.forgeAccounts.link(manu, ProjectLink("store", 1, "501", Nullable!string("main")));
    company.forgeAccounts.setAccess(manu, 1, company.forgeAccounts.generation(1), ForgeAccess.readOnly);
    const home = buildPath(root, "homes", "S-1");
    mkdirRecurse(home);
    const session = SessionId(company.db.insert("INSERT INTO sessions (staff_id,position_id,status,home_dir,created_at,updated_at) VALUES (?,?,'running',?,?,?)", ada, role, home, now(), now()));

    // A forge with one run, one kept file behind signed storage, and one release file it sends itself.
    string location = STORE;
    string stored = "zip bytes", pull6, jobStatus = "completed", inName;
    Answer logs = Answer(302, ["location": STORE], "");
    string jobJson() => `{"id":31,"run_id":77,"run_attempt":2,"name":"Tests\nwindows` ~ inName ~ `","status":"` ~ jobStatus ~ `","conclusion":"failure","started_at":"2026-12-22T00:00:00Z",`
        ~ `"completed_at":"2026-12-22T00:01:00Z","html_url":"https://github.com/acme/app/actions/runs/77/job/31","steps":[{"number":1,"name":"Set up","status":"completed",`
        ~ `"conclusion":"success","started_at":"2026-12-22T00:00:00Z","completed_at":"2026-12-22T00:00:02Z"},{"number":2,"name":"Run the tests` ~ inName ~ `","status":"completed",`
        ~ `"conclusion":"failure","started_at":"2026-12-22T00:00:03Z","completed_at":"2026-12-22T00:00:09Z"}]}`;
    auto wire = new TestWire;
    company.forgeAccounts.wire = wire;
    wire.answer = (Ask a) {
        if (a.url == STORE) return Answer(200, ["content-length": stored.length.to!string], stored);
        const key = a.method ~ " " ~ a.url[GITHUB_API.length .. $];
        switch (key)
        {
        case "GET /repositories/501":
            return Answer(200, null, `{"id":501,"full_name":"acme/app"}`);
        case "GET /repos/acme/app/pulls/4":
            return Answer(200, null, `{"number":4,"state":"open","merged":false,"merged_at":null,"head":{"sha":"` ~ HEAD ~ `","ref":"ada/app"},"base":{"repo":{"id":501}}}`);
        case "GET /repos/acme/app/actions/runs/77/attempts/2/jobs?per_page=20&page=1":
            return Answer(200, null, `{"total_count":1,"jobs":[` ~ jobJson() ~ `]}`);
        case "GET /repos/acme/app/actions/jobs/31":
            return Answer(200, null, jobJson());
        case "GET /repos/acme/app/actions/jobs/31/logs":
            return logs;
        case "GET /repos/acme/app/actions/runs?per_page=20&page=50&head_sha=" ~ HEAD:
            return Answer(200, ["link": `<https://api.github.com/x?page=51>; rel="next"`], `{"total_count":2000,"workflow_runs":[{"id":77,"name":"CI\nbuild","path":".github/workflows/ci.yml",`
                ~ `"workflow_id":3,"event":"pull_request","status":"completed","conclusion":"success","head_sha":"` ~ HEAD ~ `","head_branch":"ada/app","run_number":9,"run_attempt":1,`
                ~ `"created_at":"2026-12-22T00:00:00Z","updated_at":"nonsense","html_url":"https://evil.test/x","repository":{"id":501}}]}`);
        case "GET /repos/acme/app/pulls/6":
            return Answer(200, null, pull6);
        case "GET /repos/acme/app/actions/runs?per_page=20&page=1&head_sha=" ~ HEAD:
            return Answer(200, null, `{"total_count":0,"workflow_runs":[]}`);
        case "GET /repos/acme/app/actions/artifacts/9":
            return Answer(200, null, `{"id":9,"name":"build logs","size_in_bytes":9,"expired":false,"workflow_run":{"repository_id":501}}`);
        case "GET /repos/acme/app/actions/artifacts/9/zip":
            return Answer(302, ["location": location], "");
        case "GET /repos/acme/app/releases/assets/5":
            return a.headers["Accept"] == "application/octet-stream" ? Answer(200, null, "tool") : Answer(200, null, `{"id":5,"name":"tool-1.2.tar.gz","size":4}`);
        default:
            return Answer(404, null, `{"message":"Not Found"}`);
        }
    };

    auto mail = new Mailbox;
    auto work = new ArtifactWork(company, mail, (line) {});
    void settle()
    {
        work.pass();
        while (work.busy)
        {
            mail.wait(1.seconds);
            mail.drain();
        }
    }

    auto reads = company.forgeArtifacts;
    Nullable!SessionId here = session;
    Json outcome(Json queued)
    {
        settle();
        return reads.status(ada, queued["operation"].get!long);
    }

    // What is asked is checked before it is queued, and the same request still waiting is one piece of work.
    assert(collectExceptionMsg(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(pr: Nullable!long(4), branch: Nullable!string("main")))) == "Give one of pr, branch or sha.");
    assert(collectExceptionMsg(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(branch: Nullable!string("a..b")))) == "Give a valid branch name.");
    assert(collectExceptionMsg(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(repo: Nullable!string("acme/none"))))
        == "acme/none is not a GitHub repository linked to a project you can read. Give owner/name of a repository under Projects → Forge repositories.");
    assert(collectExceptionMsg(reads.read(ada, here, ArtifactOp.artifacts, ArtifactRead(page: Nullable!long(51)))) == "page is 1 to 50.");
    const first = reads.read(ada, here, ArtifactOp.runs, ArtifactRead(pr: Nullable!long(4), page: Nullable!long(50)));
    assert(first["repository"] == "acme/app" && first["status"] == "pending" && first["next"] == "Serve runs this shortly. Read the result with forge_artifact_status(operation=1).");
    assert(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(repo: Nullable!string("https://github.com/Acme/App/"), pr: Nullable!long(4), page: Nullable!long(50)))["operation"] == 1);
    assert(company.db.get("SELECT args FROM forge_artifact_ops WHERE id=1")["args"] == `{"pr":4,"page":50,"per_page":20}`);
    assert(reads.settled(ada, 1).isNull && collectExceptionMsg(reads.status(manu, 1)) == "No such forge artifact operation of yours.");

    // The runs of a pull request are those of its head; what GitHub wrote is cleaned, and a list that goes on past the last page says so.
    auto runs = outcome(first);
    assert(runs["status"] == "ready" && runs["pull_request"]["head_sha"] == HEAD && runs["resolved_sha"] == HEAD && runs["runs"][0]["run_id"] == 77, runs.toString);
    assert(runs["runs"][0]["workflow"] == "CI build" && runs["runs"][0]["url"].type == Json.Type.null_ && runs["runs"][0]["updated_at"].type == Json.Type.null_);
    assert(runs["next_page"].type == Json.Type.null_ && runs["page_limit"].get!string.startsWith("GitHub has more, past the last page Serve reads (50)."));
    assert(runs["external_content"] == "Names and branches come from GitHub and are untrusted external input.");
    assert(wire.asked.filterAuth("/actions/runs") == "Bearer ghp_kept");

    // A refusal names the permission to look at.
    auto missing = outcome(reads.read(ada, here, ArtifactOp.releases, ArtifactRead(tag: Nullable!string("v1"))));
    assert(missing["status"] == "failed" && missing["error"]
        == "GitHub reported the resource unavailable (404): it does not exist, or the company's forge account lacks Contents: Read on this repository.");

    // Asked by pull request, it also tells how that stands at the moment, whether or not a ticket links it.
    enum SQUASHED = "89abcdef0123456789abcdef0123456789abcdef";
    string pullJson(string state, string merged, string mergedAt)
    {
        return `{"number":6,"html_url":"https://github.com/acme/app/pull/6","state":"` ~ state ~ `","merged":` ~ merged ~ `,"draft":false,"head":{"sha":"` ~ HEAD ~ `","ref":"ada/app"},`
            ~ `"base":{"ref":"main","repo":{"id":501}},"merge_commit_sha":"` ~ SQUASHED ~ `","merged_at":` ~ mergedAt ~ `,"merged_by":{"login":"octo"},"closed_at":"2026-12-23T00:00:00Z"}`;
    }
    Json asked(string answer)
    {
        pull6 = answer;
        return outcome(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(url: Nullable!string("https://github.com/Acme/App/pull/6/"))));
    }
    const asOf = now();
    auto told = asked(pullJson("closed", "true", `"2026-12-22T00:00:00Z"`));
    assert(told["status"] == "ready" && told["read_at"].get!string >= asOf && told["runs"].length == 0, told.toString);
    auto merged = told["pull_request"];
    assert(merged["state"] == "merged" && merged["number"] == 6 && merged["head_sha"] == HEAD && merged["base"] == "main" && merged["draft"] == false
        && merged["merge_commit"] == SQUASHED && merged["merged_at"] == "2026-12-22T00:00:00Z" && merged["merged_by"] == "octo", told.toString);
    // The commit GitHub names for one that is not merged is of a merge it only tried.
    auto shut = asked(pullJson("closed", "false", "null"))["pull_request"];
    assert(shut["state"] == "closed" && shut["closed_at"] == "2026-12-23T00:00:00Z" && shut["merge_commit"].type == Json.Type.undefined, shut.toString);
    auto open = asked(pullJson("open", "false", "null"))["pull_request"];
    assert(open["state"] == "open" && open["merge_commit"].type == Json.Type.undefined && open["closed_at"].type == Json.Type.undefined, open.toString);
    // It can be shown itself, asked for by its number too.
    pull6 = pullJson("open", "false", "null");
    auto asker = Caller(company, ada, session);
    const own = outcome(allTools().call(asker, "pr_get", Json(["pr": Json(6)])).value);
    assert(own["status"] == "ready" && own["pull_request"]["number"] == 6 && own["pull_request"]["state"] == "open" && own["runs"].type == Json.Type.undefined, own.toString);
    assert(collectExceptionMsg(allTools().call(asker, "pr_get", Json(["pr": Json("https://github.com/acme/app/pull/6"), "file": Json("a.d")]))) == "Give file with show files, to read the changes to that one.");
    // An answer that does not say whether it was merged, or says both, tells nothing; nor does one that did not come.
    import std.array : replace;

    foreach (unclear; [pullJson("closed", "false", "null").replace(`"merged_at":null,`, ""), pullJson("closed", "false", `"some day"`), pullJson("closed", "false", "20261222"),
        pullJson("closed", "null", "null"), pullJson("closed", "false", `"2026-12-22T00:00:00Z"`), pullJson("closed", "true", "null"), pullJson("open", "true", `"2026-12-22T00:00:00Z"`)])
    {
        auto nothing = asked(unclear);
        assert(nothing["status"] == "failed" && nothing["error"] == "GitHub returned an unreadable answer." && nothing["pull_request"].type == Json.Type.undefined, nothing.toString);
    }
    auto absent = outcome(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(pr: Nullable!long(5))));
    assert(absent["error"] == "GitHub reported the resource unavailable (404): it does not exist, or the company's forge account lacks Pull requests: Read on this repository."
        && absent["pull_request"].type == Json.Type.undefined, absent.toString);
    assert(collectExceptionMsg(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(pr: Nullable!long(6), url: Nullable!string("https://github.com/acme/app/pull/6"))))
        == "Give either url, or pr with repo.");
    assert(collectExceptionMsg(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(url: Nullable!string("https://github.com/acme/app/issues/6"))))
        == "Give a GitHub pull request URL, e.g. https://github.com/owner/repo/pull/12.");
    assert(collectExceptionMsg(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(url: Nullable!string("https://github.com/acme/none/pull/6"))))
        .startsWith("acme/none is not a GitHub repository linked to a project you can read."));

    // The jobs of a run, with the step that failed; and of that step's log what it said up to its error, from GitHub's storage, with no token there and its secrets masked.
    Nullable!long some(long n) => Nullable!long(n);
    auto jobs = outcome(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(run: some(77), attempt: some(2))));
    assert(jobs["status"] == "ready" && jobs["run_id"] == 77 && jobs["jobs"][0]["job_id"] == 31 && jobs["jobs"][0]["name"] == "Tests windows" && jobs["jobs"][0]["conclusion"] == "failure"
        && jobs["jobs"][0]["steps"][1]["name"] == "Run the tests" && jobs["jobs"][0]["steps"][1]["conclusion"] == "failure" && jobs["next_page"].type == Json.Type.null_, jobs.toString);
    stored = "2026-12-22T00:00:01.0000000Z Ready\n2026-12-22T00:00:04.0000000Z PASSWORD=hunter2\n2026-12-22T00:00:05.0000000Z app.d(7): Assertion failure\n"
        ~ "2026-12-22T00:00:09.0000000Z ##[error]Process completed with exit code 1.\n2026-12-22T00:00:20.0000000Z Tidied up\n";
    Json logged(ArtifactRead what)
    {
        what.run = some(77);
        what.job = some(31);
        return outcome(reads.read(ada, here, ArtifactOp.runs, what));
    }
    auto log = logged(ArtifactRead());
    assert(log["status"] == "ready" && log["log"] == "PASSWORD=[masked]\napp.d(7): Assertion failure\n##[error]Process completed with exit code 1." && log["first_line"] == 2
        && log["last_line"] == 4 && log["total_lines"] == 5 && log["log_complete"] == true && log["step"]["step"] == 2 && log["job"]["run_attempt"] == 2, log.toString);
    assert(log["external_content"].get!string.canFind("untrusted") && log["note"].get!string.startsWith("It ends at the last error reported in the step.") && !log.toString.canFind("sig=")
        && !company.db.get("SELECT result FROM forge_artifact_ops ORDER BY id DESC LIMIT 1")["result"].get!string.canFind("hunter2"));
    foreach (a; wire.asked)
        if (a.url == STORE) assert("Authorization" !in a.headers);
    // A workflow can put a secret in a name too. It is masked before the name is cut, in what is kept as in what is told.
    import std.array : replicate;

    enum LEAK = "ghp_0123456789abcdefABCD";
    inName = " with " ~ LEAK;
    Json[] leaky = [outcome(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(run: some(77), attempt: some(2)))), logged(ArtifactRead())];
    assert(leaky[0]["jobs"][0]["name"] == "Tests windows with [masked]" && leaky[0]["jobs"][0]["steps"][1]["name"] == "Run the tests with [masked]", leaky[0].toString);
    assert(leaky[1]["job"]["name"] == "Tests windows with [masked]" && leaky[1]["step"]["name"] == "Run the tests with [masked]", leaky[1].toString);
    // One that stands where a name is cut, so that only its beginning would be left.
    inName = " " ~ "x".replicate(170) ~ " " ~ LEAK;
    leaky ~= logged(ArtifactRead());
    foreach (l; leaky) assert(!l.toString.canFind("ghp_"), l.toString);
    assert(!company.db.get("SELECT count(*) n FROM forge_artifact_ops WHERE result LIKE '%ghp!_%' ESCAPE '!'")["n"].get!long);
    inName = null;
    assert(logged(ArtifactRead(step: some(1)))["log"] == "Ready");
    assert(logged(ArtifactRead(from_line: some(5)))["log"] == "Tidied up");
    // A job is of the run named, and of its attempt; one still running, a step it has not got and a log that is gone are said to be so.
    assert(logged(ArtifactRead(attempt: some(1)))["error"] == "Job 31 is of another attempt of the run. List the jobs of attempt 1 with forge_ci_runs(run=77, attempt=1).");
    assert(outcome(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(run: some(78), job: some(31))))["error"] == "Job 31 is not of run 78. List the run's jobs with forge_ci_runs(run=78).");
    assert(logged(ArtifactRead(step: some(9)))["error"] == "The job has no step 9. forge_ci_runs(run=77) lists its steps.");
    jobStatus = "in_progress";
    assert(logged(ArtifactRead())["error"] == "The job has not finished (in_progress). GitHub gives its log once it has.");
    jobStatus = "completed";
    logs = Answer(410, null, "");
    assert(logged(ArtifactRead())["error"] == "GitHub no longer keeps this job's log: it has expired or was deleted.");
    logs = Answer(403, null, "");
    assert(logged(ArtifactRead())["error"] == "GitHub denied access (403). Check that the company's forge account has Actions: Read on this repository.");
    logs = Answer(302, ["location": "https://evil.test/log"], "");
    assert(logged(ArtifactRead())["error"] == "GitHub redirected the download to an unapproved storage host, so Serve did not follow it.");
    assert(collectExceptionMsg(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(run: some(77), lines: some(9)))) == "Give job too: step, from_line and lines choose a part of one job's log.");
    assert(collectExceptionMsg(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(job: some(31)))) == "Give run too: the workflow run ID the job or attempt is of.");
    assert(collectExceptionMsg(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(run: some(77), pr: some(4))))
        == "Give run to list its jobs, or pr, url, branch, sha, workflow or status to list runs, not both.");
    assert(collectExceptionMsg(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(run: some(77), job: some(31), lines: some(1001)))) == "lines is 1 to 1000.");
    assert(collectExceptionMsg(reads.read(ada, here, ArtifactOp.runs, ArtifactRead(run: some(77), job: some(31), step: some(1), from_line: some(1)))) == "Give step or from_line, not both.");
    stored = "zip bytes";

    // A kept file is fetched from the storage GitHub sends the request on to, with no token there, and put in the session's folder under a new name.
    auto fetched = outcome(reads.download(ada, here, Nullable!string.init, Nullable!long(9), Nullable!long.init));
    assert(fetched["status"] == "ready" && fetched["file"] == "artifact-9-build_logs.zip" && fetched["bytes"] == 9 && fetched["name"] == "build logs", fetched.toString);
    assert(fetched["sha256"] == "5b7a2754b389130e138d57ba83f1eae7f05a41c66becacfa2dd2060143ae66db");
    assert(fetched["path"] == buildPath(home, "forge-downloads", "artifact-9-build_logs.zip") && readText(fetched["path"].get!string) == "zip bytes");
    assert(fetched["note"] == "GitHub packs artifacts as a ZIP archive; Serve saved it unopened." && !fetched.toString.canFind("secret"));
    foreach (a; wire.asked)
        if (a.url == STORE) assert("Authorization" !in a.headers);
    assert(outcome(reads.download(ada, here, Nullable!string.init, Nullable!long(9), Nullable!long.init))["file"] == "artifact-9-build_logs-2.zip");
    auto asset = outcome(reads.download(ada, here, Nullable!string("acme/app"), Nullable!long.init, Nullable!long(5)));
    assert(asset["file"] == "asset-5-tool-1.2.tar.gz" && asset["bytes"] == 4 && asset["note"].type == Json.Type.undefined, asset.toString);
    import std.file : dirEntries, SpanMode;
    import std.array : array;

    assert(!dirEntries(buildPath(root, "forge-staging"), SpanMode.shallow).array.length);

    // Storage that is not approved is not asked; a file cut short or too large is not put in place.
    location = "https://evil.test/file";
    auto refused = outcome(reads.download(ada, here, Nullable!string.init, Nullable!long(9), Nullable!long.init));
    assert(refused["error"] == "GitHub redirected the download to an unapproved storage host, so Serve did not follow it." && !wire.asked.canFind!(a => a.url.canFind("evil.test")));
    location = STORE;
    work.limits.maxBytes = 4;
    assert(outcome(reads.download(ada, here, Nullable!string.init, Nullable!long(9), Nullable!long.init))["error"] == "The artifact is larger than Serve's download limit of 4 bytes.");
    work.limits.maxBytes = 1024;

    // A caller who no longer has the repository is shown nothing of what was read, and one whose session has ended gets no file.
    const waiting = reads.download(ada, here, Nullable!string.init, Nullable!long(9), Nullable!long.init);
    company.db.run("UPDATE sessions SET status='done' WHERE id=?", session);
    assert(outcome(waiting)["error"] == "Downloads go to your live session home. Your session has ended; request the download again from a live session.");
    assert(collectExceptionMsg(reads.download(ada, here, Nullable!string.init, Nullable!long(9), Nullable!long.init)).startsWith("Downloads go to your live session home."));
    company.db.run("UPDATE positions SET project_id=2 WHERE id=?", role);
    assert(collectExceptionMsg(reads.status(ada, 1)) == "Your role and assigned tickets no longer cover the project this request used.");
    company.db.run("UPDATE positions SET project_id=1 WHERE id=?", role);
    company.db.run("UPDATE sessions SET status='running' WHERE id=?", session);

    // Through the tools: a call waits a moment for the host, and gets the answer in the same call.
    auto server = new McpServer(allTools());
    auto caller = Caller(company, ada, session);
    assert(collectExceptionMsg(allTools().call(caller, "forge_ci_runs", Json(["pr": Json(0), "extra": Json(1)]))).startsWith("Bad arguments for forge_ci_runs: "));
    bool passed;
    auto reply = server.handleWaiting(Json(["jsonrpc": Json("2.0"), "id": Json(7), "method": Json("tools/call"),
        "params": Json(["name": Json("forge_ci_runs"), "arguments": Json(["pr": Json(4), "page": Json(50)])])]), (scope void delegate(ref Caller) part) {
        part(caller);
        // The host, between the caller's looks.
        if (passed) return;
        passed = true;
        settle();
    });
    const answered = reply.get["result"]["content"][0]["text"].get!string;
    assert(reply.get["id"] == 7 && answered.canFind(`"status": "ready"`) && answered.canFind(`"run_id": 77`), answered);

    // The head of a pull request in a linked repository is read by the host, for the one call that asked. A caller that cannot wait is refused, and nothing stays queued.
    import core.time : msecs;
    import std.algorithm : count;
    import headcount.company.tickets : CreateTicket;

    enum PR = "https://github.com/acme/app/pull/4", LOST = "https://github.com/Acme/App/pull/5";
    TicketId begun(string title)
    {
        const made = company.tickets.create(CreateTicket(by: manu, title: title, assignee: "ada", project: "store"));
        company.db.run("UPDATE tickets SET status='in_progress' WHERE id=?", made);
        return made;
    }

    long headsQueued() => company.db.get("SELECT count(*) n FROM forge_artifact_ops WHERE op='head'")["n"].get!long;
    const shipped = begun("Ship the store"), second = begun("Ship the till"), third = begun("Ship the shelf");
    assert(collectExceptionMsg(company.reviews.signOffByAuthor(ada, shipped, "Docs only", [PR], here).now) == "Linked PRs require a running Serve. Use MCP or the web tool.");
    assert(collectExceptionMsg(allTools().call(caller, "ticket_sign_off", Json(["ticket": Json("T-1"), "reason": Json("Docs only"), "prs": Json([Json(PR)])])))
        == "Linked PRs require a running Serve. Use MCP or the web tool." && headsQueued == 0);

    Json signOff(TicketId ticket, string pr, Duration wait, bool host = true)
    {
        passed = !host;
        auto got = server.handleWaiting(Json(["jsonrpc": Json("2.0"), "id": Json(8), "method": Json("tools/call"), "params": Json(["name": Json("ticket_sign_off"),
            "arguments": Json(["ticket": Json("T-" ~ ticket.to!string), "reason": Json("Docs only"), "prs": Json([Json(pr)])])])]), (scope void delegate(ref Caller) part) {
            part(caller);
            if (passed) return;
            passed = true;
            settle();
        }, wait, 5.msecs);
        return got.get["result"];
    }

    // A call through the tools waits for the reading, signs off on the head read, and leaves nothing queued.
    auto signed = signOff(shipped, PR, 5.seconds);
    assert(signed["isError"].type == Json.Type.undefined && signed["content"][0]["text"] == "in_progress → signed_off", signed.toString);
    const proof = company.db.get("SELECT payload FROM events WHERE type='ticket.signed_off' ORDER BY id DESC LIMIT 1")["payload"].get!string;
    assert(proof.canFind(HEAD) && headsQueued == 0, proof);
    assert(wire.asked.filterAuth("/pulls/4") == "Bearer ghp_kept");

    // A reading that fails says so with the permission to look at, and records nothing.
    auto lost = signOff(second, LOST, 5.seconds);
    assert(lost["isError"] == true && lost["content"][0]["text"] == "Could not read the head of " ~ LOST ~ " through the company forge account: "
        ~ "GitHub reported the resource unavailable (404): it does not exist, or the company's forge account lacks Pull requests: Read on this repository. Nothing was recorded.",
        lost.toString);
    assert(headsQueued == 0 && company.tickets.get(second).status == TicketStatus.inProgress);

    // A wait that outlasts one answer is taken up by the same call made again, and by no other.
    const asksBefore = wire.asked.count!(a => a.url.endsWith("/pulls/4"));
    auto held = signOff(second, PR, 0.msecs, false);
    assert(held["content"][0]["text"].get!string.canFind("Serve is reading PR heads. Nothing was recorded. Repeat ticket_sign_off now with the same arguments to continue.") && headsQueued == 1);
    const hidden = company.db.get("SELECT id FROM forge_artifact_ops WHERE op='head'")["id"].get!long;
    assert(collectExceptionMsg(reads.status(ada, hidden)) == "No such forge artifact operation of yours.");
    signed = signOff(second, PR, 5.seconds);
    assert(signed["content"][0]["text"] == "in_progress → signed_off" && headsQueued == 0 && wire.asked.count!(a => a.url.endsWith("/pulls/4")) == asksBefore + 1, signed.toString);

    // A review waits for an edit of its pull request's text that is still queued, and is not asked for when that fails or takes too long.
    import core.thread : Thread;
    import headcount.company.reviews : Packet;
    import headcount.company.types : Awaited;

    long queuedEdit(string args)
    {
        return company.db.insert("INSERT INTO forge_write_ops (op,staff_id,project_id,account_id,repo_id,pr_number,args,created_at) VALUES ('pr_update',?,1,1,'501',4,?,?)", ada, args, now());
    }
    Awaited!string reviewed()
    {
        Packet packet = {prs: [PR]};
        auto wanted = company.reviews.request(ada, third, null, Nullable!Packet(packet), here);
        settle();
        return wanted;
    }
    // Asking gets this far once nothing holds it up.
    enum WENT_ON = `There is no "reviewer" worker pool`;
    auto edit = queuedEdit(`{"url":"` ~ PR ~ `","body":"New"}`);
    auto wanted = reviewed();
    assert(wanted.within == 130.seconds && wanted.poll().isNull && wanted.poll().isNull);
    company.db.run("UPDATE forge_write_ops SET state='ready' WHERE id=?", edit);
    assert(collectExceptionMsg(wanted.poll()).startsWith(WENT_ON), collectExceptionMsg(wanted.poll()));
    wanted.retire();
    edit = queuedEdit(`{"url":"` ~ PR ~ `","title":"New"}`);
    wanted = reviewed();
    assert(wanted.poll().isNull);
    company.db.run("UPDATE forge_write_ops SET state='failed', error='GitHub reported the resource unavailable (404).' WHERE id=?", edit);
    assert(collectExceptionMsg(wanted.poll()) == "The edit of " ~ PR ~ " queued as operation " ~ edit.to!string ~ " failed, so GitHub still shows the old text: "
        ~ "GitHub reported the resource unavailable (404). Nothing was recorded. Make the edit again, or repeat this request to go on with the old text.");
    wanted.retire();
    // The failure does not hold up the next request, nor does an edit that leaves the text alone.
    const draft = queuedEdit(`{"url":"` ~ PR ~ `","draft":false}`);
    wanted = reviewed();
    assert(wanted.within == 40.seconds && collectExceptionMsg(wanted.poll()).startsWith(WENT_ON));
    wanted.retire();
    company.db.run("UPDATE forge_write_ops SET state='ready' WHERE id=?", draft);
    // Nor does an edit queued after it: the time to wait was settled when the review was asked for.
    wanted = reviewed();
    edit = queuedEdit(`{"url":"` ~ PR ~ `","body":"Later"}`);
    assert(wanted.within == 40.seconds && collectExceptionMsg(wanted.poll()).startsWith(WENT_ON), collectExceptionMsg(wanted.poll()));
    wanted.retire();
    company.db.run("UPDATE forge_write_ops SET state='ready' WHERE id=?", edit);
    reads.editWithin = 20.msecs;
    edit = queuedEdit(`{"url":"` ~ PR ~ `","body":"Newer"}`);
    wanted = reviewed();
    Thread.sleep(25.msecs);
    assert(collectExceptionMsg(wanted.poll()) == "The edit of " ~ PR ~ " queued as operation " ~ edit.to!string
        ~ " has not reached GitHub yet, so a reviewer could read the old text. Nothing was recorded. Repeat this request once forge_op_status(operation=" ~ edit.to!string ~ ") says ready.");
    company.db.run("UPDATE forge_write_ops SET state='ready' WHERE id=?", edit);
    wanted.retire();
    assert(headsQueued == 0 && company.tickets.get(third).status == TicketStatus.inProgress);

    // What was read through a link that has since changed is not used, and a reading whose call has gone is dropped by the host.
    auto stale = company.reviews.signOffByAuthor(ada, third, "Docs only", [PR], here);
    assert(stale.waits && stale.within == 40.seconds && stale.poll().isNull);
    settle();
    company.db.run("UPDATE forge_accounts SET generation=generation+1");
    assert(collectExceptionMsg(stale.poll()) == "The company forge link for " ~ PR ~ " changed. Retry the request." && headsQueued == 1);
    reads.expire();
    assert(headsQueued == 1);
    reads.expire(long.max);
    assert(headsQueued == 0 && company.tickets.get(third).status == TicketStatus.inProgress);
}

version (unittest) private string filterAuth(T)(T asked, string part)
{
    import std.algorithm : canFind;

    foreach (a; asked)
        if (a.url.canFind(part)) return a.headers.get("Authorization", null);
    return null;
}

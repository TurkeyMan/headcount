/**
 * The repositories the host keeps for workers, and the worktrees workers have of them in their homes.
 *
 * Workers queue what they want through the worktree tools; the host does it, because only the host holds
 * a forge's credentials and a tool call cannot wait for Git. For each linked repository there is a bare
 * mirror, `<root>/<folder>.git`, holding every remote branch under `refs/remotes/origin/*`, so that a
 * worker's own branches never collide with remote names.
 *
 * A worktree shares its mirror's metadata, so a worker can write the mirror's config. A credential therefore
 * never goes near it. The host fetches from the forge into a staging repository of its own,
 * `<root>/.serve/<folder>.git`, which no worktree links to, and whose config it writes afresh just before
 * each such fetch, and which nobody else may reach. The mirror then fetches from staging with no credential,
 * borrowing its objects, and must end at the same base.
 *
 * Where agents are confined, one sees its own worktrees and the mirrors they belong to, and can read the objects those
 * borrow. The host's calls on a mirror or a worktree are confined as well.
 *
 * One piece of work is done at a time, on a thread of its own. It reads and writes the company only through
 * the host's mailbox, and what was interrupted by a stop stays queued for the next start.
 *
 * What piles up in the repositories is packed beside that work and never holds it up. Nothing is dropped from them, however
 * old: a worker's own Git can take up an object again at any moment, and the mirror borrows from staging.
 */
module headcount.host.mirrors;

import core.time : days, minutes, MonoTime;
import std.algorithm : canFind, endsWith, filter, map, startsWith;
import std.array : array, split;
import std.conv : to;
import std.file : exists, mkdirRecurse;
import std.path : baseName, buildPath, dirName, isAbsolute;
import std.string : strip, toLower;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.agent.sandbox : Sight;
import headcount.background : background;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.types;
import headcount.company.worktrees : checkBranch, checkWorktreeName, ManagedWorktree;
import headcount.db : found, now;
import headcount.host.git;
import headcount.host.mailbox : Mailbox;

/// Staging's whole config, written before every fetch that carries a credential.
private enum STAGING_CONFIG = "[core]\n\trepositoryformatversion = 0\n\tbare = true\n[gc]\n\tauto = 0\n";

/// Why a worktree is locked: a confined worker's Git sees only its own, and would forget the others when it prunes.
private enum LOCKED = "kept by Headcount";

private enum PRUNE_EVERY = 1.minutes, CLONE_RETRY = 5.minutes;
/// How often the repositories are looked at for what has piled up, and how long one that was packed is left alone.
private enum TIDY_EVERY = 10.minutes, TIDY_AGAIN = 1.days, TIDY_TIMEOUT = 60.minutes;
/// How many packs a repository may have. It is Git's own limit, and so is the one for loose objects.
private enum PACKS = 50;

private bool isRepositoryId(string s)
{
    import std.ascii : isDigit;
    import std.algorithm : all;

    return s.length >= 1 && s.length <= 19 && s[0] != '0' && s.all!isDigit;
}

private bool isObject(string s)
{
    import std.algorithm : all;

    return (s.length == 40 || s.length == 64) && s.all!(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));
}

// Whether a mirror's config holds a setting a worker could use to send the host's fetch elsewhere or to run a command in the host's calls.
private bool unsafeSetting(string key)
{
    import std.regex : ctRegex, matchFirst;

    return !key.toLower.matchFirst(ctRegex!(`^(?:url\.|https?\.|credential\.|include\.|includeif\.|protocol\.|filter\.|uploadpack\.|transfer\.|fetch\.|remote\.|alias\.|pager\.|`
        ~ `core\.(?:sshcommand|askpass|gitproxy|hookspath|fsmonitor|alternaterefscommand|attributesfile|worktree|excludesfile|editor|pager)$|extensions\.|gpg\.|diff\.|merge\.|gc\.recentobjectshook$)`)).empty;
}

private bool deviceName(string part)
{
    import std.regex : ctRegex, matchFirst;

    return !part.matchFirst(ctRegex!(`^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)`, "i")).empty;
}

/// Where a company's mirrors are kept: in its home, or with `HARNESS_MIRROR_ROOT` in a folder of its own under that.
string defaultMirrorRoot(Company company)
{
    import std.digest : toHexString;
    import std.digest.sha : sha256Of;
    import std.process : environment;

    const given = environment.get("HARNESS_MIRROR_ROOT", null);
    if (!given.length) return buildPath(company.context.home, "mirrors");
    if (!isAbsolute(given)) throw new Exception("HARNESS_MIRROR_ROOT must be an absolute directory");
    import headcount.company.context : canonicalHomeKey;

    return buildPath(given, sha256Of(canonicalHomeKey(company.context.home)).toHexString.idup.toLower[0 .. 16]);
}

final class Mirrors
{
    private Company company;
    private Mailbox mail;
    private void delegate(string) log;
    private bool busy_;
    private bool[string] stale, pruneDue;
    private MonoTime pruneAt, tidyAt;
    private bool tidying;
    private MonoTime[string] tidied; // when each repository was last packed; used on the tidying thread alone
    private size_t looseLimit = 6700;
    private string[] isolated;
    private bool lockedAll; // whether the worktrees from before the workers were confined have been locked

    /// Where the mirrors are kept.
    immutable string root;

    /// Git, as it is run here.
    Git git;
    private Git tidier; // its calls run beside those of the queue

    /// Where a repository is fetched from and pushed to, by its name. Tests put a local one here.
    string delegate(string name) remoteUrl;

    this(Company company, Mailbox mail, void delegate(string) log, string root = null)
    {
        this.company = company;
        this.mail = mail;
        this.log = log;
        this.root = root.length ? root : defaultMirrorRoot(company);
        if (!isAbsolute(this.root)) throw new Exception("The mirror root must be an absolute directory");
        if (samePlace(company.context.homesDir, this.root) || insidePlace(company.context.homesDir, this.root)) throw new Exception("Mirrors must be outside worker homes");
        git = new Git;
        tidier = new Git;
        tidyAt = MonoTime.currTime + TIDY_EVERY;
        remoteUrl = (string name) => "https://github.com/" ~ name ~ ".git";
    }

    /// Whether a piece of work is in progress.
    bool busy() const => busy_ || tidying;

    /// Stop the call in progress. What it was doing stays queued and is done after the next start.
    void stop()
    {
        git.stop();
        tidier.stop();
    }

    // ── on the host's thread ──

    private string folder(string repository)
    {
        if (!isRepositoryId(repository)) fail("Invalid repository ID.");
        auto row = company.db.get("SELECT folder FROM forge_repository_folders WHERE repo_id=?", repository);
        return row.found ? row["folder"].get!string : repository;
    }

    /// The mirror of a repository, and the host's own staging repository for it.
    string mirrorPath(string repository) => buildPath(root, folder(repository) ~ ".git");
    /// ditto
    string stagingPath(string repository) => buildPath(root, ".serve", folder(repository) ~ ".git");

    /// Let a confined session see the mirrors its worktrees belong to, or may: Git in a worktree works in its mirror as well, and reads what that borrows.
    void shows(const Session s, ref Sight sight)
    {
        foreach (id; company.worktrees.repositories(s))
        {
            const mirror = mirrorPath(id);
            if (!mirror.exists) continue;
            sight.writable ~= mirror;
            sight.readable ~= buildPath(stagingPath(id), "objects");
        }
    }

    /// A merge was made or seen on a forge: this repository's mirror is fetched next, before other queued work.
    void advance(long account, string repository)
    {
        if (isRepositoryId(repository) && mirrorPath(repository).exists) stale[account.to!string ~ ":" ~ repository] = true;
    }

    /**
     * Before a session's home is deleted: the links inside its worktrees are taken away, so that deleting the
     * home never reaches what a link points at, and the worktrees are no longer counted. The mirrors are pruned next.
     */
    void releaseHome(string home)
    {
        foreach (row; company.db.list!ManagedWorktree("SELECT * FROM managed_worktrees WHERE removed_at IS NULL AND home=?", home))
        {
            try
                if (row.path.exists && insidePlace(home, row.path)) unlinkLinksWithin(row.path);
            catch (Exception e) log("[worktrees] could not unlink links in " ~ row.path ~ ": " ~ e.msg);
            company.db.run("UPDATE managed_worktrees SET removed_at=? WHERE id=? AND removed_at IS NULL", now(), row.id);
            pruneDue[row.repo_id] = true;
        }
    }

    /// Start the next piece of work, if none is in progress. Called every pass of the host.
    void pass()
    {
        if (git.isStopped) return;
        if (!tidying && MonoTime.currTime >= tidyAt) tidy();
        if (busy_ || !due()) return;
        busy_ = true;
        background({
            try cycle();
            catch (Throwable t)
            {
                if (!git.isStopped) say("[worktrees] " ~ t.msg);
            }
            mail.send({ busy_ = false; });
        });
    }

    // Whether there is anything for a cycle to do: asked first, so that an idle company starts no thread.
    private bool due()
    {
        if (stale.length || pruneDue.length || MonoTime.currTime >= pruneAt) return true;
        if (company.db.get("SELECT 1 FROM managed_worktree_ops WHERE state='pending' LIMIT 1").found) return true;
        if (company.db.get("SELECT 1 FROM forge_write_ops WHERE state='pending' AND op='push' LIMIT 1").found) return true;
        return cloneDue().found;
    }

    // ── beside the queue ──

    // Look through the repositories and pack those where much has piled up.
    private void tidy()
    {
        tidyAt = MonoTime.currTime + TIDY_EVERY;
        string[2][] repositories;
        foreach (row; company.db.all("SELECT DISTINCT repo_id FROM forge_project_repositories"))
            repositories ~= [mirrorPath(row["repo_id"].get!string), stagingPath(row["repo_id"].get!string)];
        if (!repositories.length) return;
        tidying = true;
        background({
            foreach (pair; repositories)
            {
                tidy(pair[0], () => checkMirror(pair[0], tidier), among(pair[0]));
                tidy(pair[1], () => secured(pair[1]), GitCall.init);
            }
            mail.send({ tidying = false; });
        });
    }

    // Pack one repository. What nothing reaches goes into a pack of its own, so that no pile of it is left to look at again.
    // The old packs go once the new ones stand, so calls of the queue and of workers can run meanwhile, and a stop loses nothing.
    private void tidy(string repository, scope string delegate() checked, GitCall call)
    {
        const last = tidied.get(repository, MonoTime.init);
        if (tidier.isStopped || (last != MonoTime.init && MonoTime.currTime - last < TIDY_AGAIN)) return;
        try
        {
            if (!repository.exists || !untidy(repository)) return;
            const began = tidied[repository] = MonoTime.currTime;
            const actual = checked();
            const packs = buildPath(actual, "objects", "pack");
            if (call.writes.length) only(actual, ["find", packs, "-maxdepth", "1", "-type", "f", "(", "-name", "tmp_*", "-o", "-name", ".tmp-*", ")", "-mtime", "+0", "-delete"]);
            else discardUnfinished(packs);
            call.timeout = TIDY_TIMEOUT;
            tidier.must(["-c", "pack.threads=2", "--git-dir=" ~ actual, "repack", "-d", "-l", "--quiet", "--cruft"], call);
            say("[worktrees] packed " ~ actual ~ " in " ~ (MonoTime.currTime - began).total!"seconds".to!string ~ " s");
        }
        catch (Exception e)
        {
            if (!tidier.isStopped) say("[worktrees] could not pack " ~ repository ~ ": " ~ short_(e.msg));
        }
    }

    // Loose objects are spread evenly over 256 folders by their names, so one folder tells how many there are.
    private bool untidy(string repository)
    {
        return filesIn(buildPath(repository, "objects", "17"), "*") * 256 > looseLimit || filesIn(buildPath(repository, "objects", "pack"), "*.pack") > PACKS;
    }

    private static size_t filesIn(string folder, string pattern)
    {
        import std.file : dirEntries, SpanMode;
        import std.range : walkLength;

        return folder.exists ? dirEntries(folder, pattern, SpanMode.shallow).walkLength : 0;
    }

    // A call that was stopped leaves the pack it was writing.
    private static void discardUnfinished(string packs)
    {
        import std.datetime.systime : Clock;
        import std.file : dirEntries, remove, SpanMode;

        foreach (e; dirEntries(packs, SpanMode.shallow).array)
            if ((e.name.baseName.startsWith("tmp_") || e.name.baseName.startsWith(".tmp-")) && Clock.currTime - e.timeLastModified > 1.days)
            {
                try remove(e.name);
                catch (Exception) {}
            }
    }

    // ── on the worker thread: the company is reached only through `on` ──

    private T on(T)(scope T delegate() job)
    {
        import std.traits : Unqual;

        Unqual!T[1] result;
        mail.ask({ result[0] = cast(Unqual!T) job(); });
        return cast(T) result[0];
    }

    private void on(scope void delegate() job)
    {
        mail.ask(job);
    }

    private void say(string line)
    {
        try on({ log(line); });
        catch (Exception) {}
    }

    private static string short_(string message) => message.length > 2000 ? message[0 .. 2000] : message;

    private void cycle()
    {
        // A mirror a merge moved comes first.
        const next = on(() {
            foreach (key; stale.byKey)
            {
                stale.remove(key);
                return key;
            }
            return cast(string) null;
        });
        if (next.length)
        {
            const parts = next.split(":");
            try sync(parts[0].to!long, parts[1], Nullable!ProjectId.init);
            catch (Exception e) say("[worktrees] mirror " ~ parts[1] ~ " did not advance: " ~ e.msg);
            return;
        }
        auto op = on(() => company.db.get("SELECT * FROM managed_worktree_ops WHERE state='pending' ORDER BY id LIMIT 1"));
        if (op.found)
        {
            settle("managed_worktree_ops", op["id"].get!long, () => run(op));
            return;
        }
        auto push = on(() => company.db.get("SELECT * FROM forge_write_ops WHERE state='pending' AND op='push' ORDER BY id LIMIT 1"));
        if (push.found)
        {
            settle("forge_write_ops", push["id"].get!long, () => this.push(push));
            return;
        }
        if (on(() => MonoTime.currTime >= pruneAt || pruneDue.length > 0)) prune();
        auto due = on(() => cloneDue());
        if (due.found) clone(due);
    }

    // Do a queued operation and record how it ended. One a stop interrupted stays queued.
    private void settle(string table, long id, scope Json delegate() work)
    {
        Json result;
        string error;
        try result = work();
        catch (Exception e)
        {
            if (git.isStopped) return;
            error = short_(e.msg);
        }
        on({
            if (error.length) company.db.run("UPDATE " ~ table ~ " SET state='failed', error=?, finished_at=? WHERE id=? AND state='pending'", error, now(), id);
            else company.db.run("UPDATE " ~ table ~ " SET state='ready', result=?, finished_at=? WHERE id=? AND state='pending'", result.toString, now(), id);
        });
    }

    // The next linked repository without a finished clone. One that failed waits before it is tried again.
    private Json cloneDue()
    {
        import headcount.db : parseTime;
        import std.datetime.systime : Clock, SysTime;
        import std.datetime.timezone : UTC;

        foreach (row; company.db.all("SELECT r.repo_id, r.name, MIN(p.account_id) account_id, MIN(p.project_id) project_id, c.state, c.error, c.updated_at
            FROM forge_project_repositories p JOIN forge_account_repositories r USING (account_id,repo_id) JOIN forge_accounts a ON a.id=p.account_id
            LEFT JOIN forge_repository_clones c ON c.repo_id=p.repo_id WHERE a.state<>'disconnected' GROUP BY p.repo_id ORDER BY p.rowid"))
        {
            const state = row["state"].type == Json.Type.string ? row["state"].get!string : "";
            if (state == "ready" ? !mirrorPath(row["repo_id"].get!string).exists
                : state != "failed" || Clock.currTime(UTC()) - parseTime(row["updated_at"].get!string).get(SysTime.init) >= CLONE_RETRY) return row;
        }
        return Json.undefined;
    }

    // Clone a linked repository before anyone needs it; tell the managers once when it fails, and once when it recovers.
    private void clone(Json repo)
    {
        const id = repo["repo_id"].get!string, name = repo["name"].get!string;
        const project = ProjectId(repo["project_id"].get!long);
        const earlier = repo["error"].type == Json.Type.string ? repo["error"].get!string : "";
        void record(string state, string error)
        {
            on({
                company.db.run("INSERT INTO forge_repository_clones (repo_id,state,error,updated_at) VALUES (?,?,?,?)
                    ON CONFLICT(repo_id) DO UPDATE SET state=excluded.state,error=excluded.error,updated_at=excluded.updated_at",
                    id, state, error.length ? Nullable!string(error) : Nullable!string.init, now());
            });
        }

        void tell(string type, string summary, bool urgent)
        {
            on({
                auto managers = company.org.staffList().filter!(s => company.org.canManage(s)).map!(s => s.id).array;
                company.events.emit(Emit(type: type, entity: company.refer(project), summary: summary, urgent: urgent, notify: managers, project_id: Nullable!ProjectId(project)));
            });
        }

        record("cloning", earlier);
        try sync(repo["account_id"].get!long, id, Nullable!ProjectId(project));
        catch (Exception e)
        {
            if (git.isStopped) return;
            const reason = short_(e.msg);
            record("failed", reason);
            say("[worktrees] could not clone " ~ name ~ ": " ~ reason);
            if (reason != earlier)
                tell("forge.clone_failed", "Could not clone " ~ name ~ ": " ~ reason
                    ~ " Agents cannot get worktrees for it until this is fixed. Serve retries every 5 minutes, or now if you save the project link again.", true);
            return;
        }
        record("ready", null);
        if (earlier.length) tell("forge.clone_recovered", "Cloned " ~ name ~ ". The earlier failure is resolved.", false);
    }

    // Worktrees whose directory is gone are no longer counted, and their mirrors are pruned.
    private void prune()
    {
        string[2][] unlocked;
        auto mirrors = on(() {
            pruneAt = MonoTime.currTime + PRUNE_EVERY;
            foreach (row; company.db.list!ManagedWorktree("SELECT * FROM managed_worktrees WHERE removed_at IS NULL"))
            {
                if (buildPath(row.path, ".git").exists)
                {
                    if (company.workdirs.confined && !lockedAll) unlocked ~= [mirrorPath(row.repo_id), row.path];
                    continue;
                }
                company.db.run("UPDATE managed_worktrees SET removed_at=? WHERE id=? AND removed_at IS NULL", now(), row.id);
                pruneDue[row.repo_id] = true;
            }
            string[2][] due;
            foreach (repo; pruneDue.keys)
            {
                pruneDue.remove(repo);
                due ~= [repo, mirrorPath(repo)];
            }
            return due;
        });
        foreach (pair; unlocked) git.run(["--git-dir=" ~ pair[0], "worktree", "lock", "--reason", LOCKED, pair[1]], among(pair[0]));
        lockedAll = true;
        foreach (pair; mirrors)
        {
            if (!pair[1].exists) continue;
            try forget(pair[1]);
            catch (Exception e) say("[worktrees] prune of " ~ pair[0] ~ " failed: " ~ e.msg);
        }
    }

    // Drop what a mirror has of worktrees whose directory is gone. Where workers are confined Git is told which those are:
    // confined as well it sees none of them, and if it were not, a link in the mirror could have it delete somewhere else.
    private void forget(string mirror)
    {
        if (!company.workdirs.confined)
        {
            git.must(["--git-dir=" ~ mirror, "worktree", "prune"]);
            return;
        }
        foreach (fields; worktreeList(mirror))
        {
            if (!fields[0].startsWith("worktree ") || fields.canFind("bare")) continue;
            const path = fields[0]["worktree ".length .. $];
            // Twice, for it is locked.
            if (!buildPath(path, ".git").exists) git.must(["--git-dir=" ~ mirror, "worktree", "remove", "--force", "--force", path], among(mirror));
        }
    }

    // Run one of the system's programs on a folder workers can write, with nothing else in its reach.
    private static void only(string folder, const string[] command)
    {
        import std.process : environment;
        import headcount.agent.sandbox : apart;
        import headcount.process : program = run, Start;

        auto env = ["HOME": environment.get("HOME", "/"), "PATH": environment.get("PATH", "/usr/bin:/bin")];
        const ran = program(apart(command, [folder], null, folder, env), Start(env: env, wholeEnv: true));
        if (ran.status) fail(command[0] ~ " in " ~ folder ~ " failed: " ~ short_(ran.output.strip));
    }

    // How a call on a mirror is made, and on a worktree of it in `home`. Workers can write in both: where they are confined, so is the call.
    private GitCall among(string mirror, string home = null)
    {
        import std.path : relativePath;

        if (!company.workdirs.confined) return GitCall.init;
        return GitCall(writes: home.length ? [mirror, home] : [mirror], reads: [buildPath(root, ".serve", relativePath(mirror, root))]);
    }

    private static struct Repo
    {
        long account;
        string id, name, base;
        string mirror, staging; // where they are kept
    }

    // The base is the project link's. The account's copy of the forge's default branch can be stale, so it serves only an unlinked repository.
    private Repo repository(long account, string id, Nullable!ProjectId project)
    {
        return on(() {
            auto row = company.db.get("SELECT r.account_id, r.repo_id, r.name, COALESCE((SELECT p.base FROM forge_project_repositories p
                    WHERE p.account_id=r.account_id AND p.repo_id=r.repo_id ORDER BY p.project_id IS ? DESC, p.project_id LIMIT 1), r.base) base
                FROM forge_account_repositories r JOIN forge_accounts a ON a.id=r.account_id WHERE r.account_id=? AND r.repo_id=? AND a.state<>'disconnected'",
                project, account, id);
            if (!row.found) fail("The repository is no longer available through a connected forge account.");
            Repo repo = {account: account, id: id, name: row["name"].get!string, base: row["base"].get!string};
            import headcount.forge.githubapi : isRef;
            import std.regex : ctRegex, matchFirst;

            if (repo.name.matchFirst(ctRegex!`^[A-Za-z0-9-]+/[\w.-]+$`).empty || !isRef(repo.base)) fail("The linked repository has an invalid name or base.");
            // A new mirror's folder is named after its repository, and keeps that name if the repository is renamed: worktrees point into it.
            if (!mirrorPath(id).exists && !stagingPath(id).exists && !repo.name.toLower.split("/").canFind!(part => deviceName(part)))
                company.db.run("INSERT OR IGNORE INTO forge_repository_folders (repo_id,folder) VALUES (?,?)", id, repo.name.toLower);
            repo.mirror = mirrorPath(id);
            repo.staging = stagingPath(id);
            return repo;
        });
    }

    // Make a bare repository at a path all at once: made under another name, then put in place.
    private void initBare(string path, string within, scope void delegate(string partial) configure)
    {
        import headcount.company.homecleanup : removeTreeWithin;
        import std.file : rename;
        import std.process : thisProcessID;

        const partial = path ~ ".init-" ~ thisProcessID.to!string;
        removeTreeWithin(partial, within);
        git.must(["init", "--bare", "--quiet", partial]);
        configure(partial);
        rename(partial, path);
    }

    /**
     * Make staging's metadata the host's own again: a fixed config with no remotes, helpers, includes or
     * redirects, and none of the files that could point Git elsewhere. Done just before each fetch that
     * carries a credential.
     */
    private string trustStaging(string staging)
    {
        import std.file : getSize, isDir, isFile, readText, remove, rename, rmdirRecurse, write;
        import std.process : thisProcessID;

        const actual = plainDirectory(staging);
        foreach (extra; ["config.worktree", "commondir", "worktrees", buildPath("objects", "info", "alternates"), buildPath("objects", "info", "http-alternates")])
        {
            const path = buildPath(actual, extra);
            if (!path.exists) continue;
            if (path.isDir) rmdirRecurse(path);
            else remove(path);
        }
        const config = buildPath(actual, "config"), temporary = config ~ ".serve-" ~ thisProcessID.to!string;
        // Left alone where it is right already: a call packing staging may be reading it.
        if (!config.exists || !config.isFile || getSize(config) != STAGING_CONFIG.length || readText(config) != STAGING_CONFIG)
        {
            write(temporary, STAGING_CONFIG);
            rename(temporary, config);
        }
        return actual;
    }

    // Staging as it is used: nobody else can reach it, and nothing in it points Git elsewhere.
    private string secured(string staging)
    {
        synchronized (this)
        {
            isolate(buildPath(root, ".serve"));
            return trustStaging(staging);
        }
    }

    /**
     * Keep the host's staging folder to the host's own account. On POSIX it is the host's with no access for
     * others; on Windows it carries one entry, for the host's account alone, with nothing inherited, which
     * also shuts out a worker run on a restricted token.
     *
     * At the first use after a start, and whenever it is found open, everything in it is looked at before it is
     * shut. Where others could change something it is refused and left as it is, for shutting it would hide that.
     */
    private void isolate(string serve)
    {
        import headcount.host.ownfolder : checkOwner, openToOthers, readByOthers;

        const actual = plainDirectory(serve);
        synchronized (this)
        {
            bool known;
            try
            {
                checkOwner(actual);
                known = isolated.canFind(actual) && !openToOthers(actual);
                if (!known)
                {
                    isolated = null;
                    readByOthers(actual);
                }
            }
            catch (Exception e)
                fail("Serve will not fetch with credentials: " ~ e.msg ~ ", so what is in " ~ actual ~ " may not be what Serve put there. Nothing was changed. A person looks at it, and moves it away or makes it Serve's own again.");
            version (Windows) windowsAcl(actual);
            else
            {
                import std.file : getAttributes, setAttributes;

                if (getAttributes(actual) & 0x3f) setAttributes(actual, 448); // 0700
                if (getAttributes(actual) & 0x3f) fail("Serve will not fetch with credentials: " ~ actual ~ " must be owned by Serve's user with mode 0700.");
            }
            if (known) return;
            // Once more now that nobody else gets in. On Windows what others were let into directly is still open to them.
            isolated = null;
            try
                foreach (path; readByOthers(actual))
                {
                    version (Windows)
                    {
                        import headcount.host.ownfolder : shutToOthers;

                        shutToOthers(path);
                    }
                }
            catch (Exception e) fail("Serve will not fetch with credentials: " ~ e.msg ~ ".");
            isolated ~= actual;
        }
    }

    version (Windows) private string[2] owner;

    version (Windows) private void windowsAcl(string dir)
    {
        import std.process : environment;
        import std.regex : ctRegex, matchFirst;

        import headcount.process : execute = run;
        import std.string : indexOf, lineSplitter;

        // By full path: a worker's PATH can put another whoami or icacls first.
        const system = buildPath(environment.get("SystemRoot", `C:\Windows`), "System32");
        string run(string tool, string[] args)
        {
            auto got = execute([buildPath(system, tool ~ ".exe")] ~ args);
            if (got.status != 0) throw new Exception(tool ~ " failed");
            return got.output;
        }

        string[] entries()
        {
            string[] found;
            size_t i;
            foreach (line; run("icacls", [dir]).lineSplitter)
            {
                auto entry = (i++ == 0 && line.length >= dir.length ? line[dir.length .. $] : line).strip;
                if (entry.canFind(":(")) found ~= entry.idup;
            }
            return found;
        }

        try
        {
            if (!owner[0].length)
            {
                auto m = run("whoami", ["/user", "/fo", "csv", "/nh"]).strip.matchFirst(ctRegex!`^"([^"]+)","(S-1-[\d-]+)"`);
                if (m.empty) throw new Exception("no account SID");
                owner = [m[1].idup, m[2].idup];
            }
            bool own(string entry)
            {
                const who = entry[0 .. entry.indexOf(":(")].toLower;
                return who == owner[0].toLower || who == owner[1].toLower;
            }
            // One entry: the host's own account, with full control, passed down to everything inside.
            bool alone(string[] found) => found.length == 1 && own(found[0]) && found[0][found[0].indexOf(":(") + 1 .. $] == "(OI)(CI)(F)";
            if (isolated.canFind(dir) && alone(entries())) return;
            // Its own access is given before any is taken away: a call packing staging, or a worktree borrowing from it, may be reading there.
            string[] mine = ["/grant:r", "*" ~ owner[1] ~ ":(OI)(CI)F", "/q"];
            run("icacls", [dir] ~ mine);
            run("icacls", [dir, "/inheritance:r", "/q"]);
            foreach (entry; entries())
                if (!own(entry))
                {
                    try run("icacls", [dir, "/remove", entry[0 .. entry.indexOf(":(")], "/q"]);
                    catch (Exception) {}
                }
            auto left = entries();
            if (!alone(left))
            {
                // Another entry of its own stood there, and stays beside the new one. It starts from nothing then.
                run("icacls", [dir, "/remove", "*" ~ owner[1], "/q"]);
                run("icacls", [dir] ~ mine);
                left = entries();
            }
            if (!alone(left))
            {
                import std.array : join;

                throw new Exception("unexpected entries remain: " ~ left.join("; "));
            }
            if (!isolated.canFind(dir)) isolated ~= dir;
        }
        catch (HeadcountError e) throw e;
        catch (Exception e)
        {
            isolated = isolated.filter!(d => d != dir).array;
            fail("Serve will not fetch with credentials: it could not restrict " ~ dir ~ " to its own account (" ~ e.msg ~ ").");
        }
    }

    // A mirror's config, which a worker can write, must not send the host's fetch from staging elsewhere or run a command in the host's calls.
    private string checkMirror(string mirror, Git by = null)
    {
        import std.algorithm : sort, uniq;
        import std.array : join;
        import std.file : getSize, isFile;

        const actual = plainDirectory(mirror);
        const config = buildPath(actual, "config");
        if (!config.exists || !config.isFile || getSize(config) > 256 * 1024) fail("The repository mirror config is not a plain file.");
        foreach (extra; ["config.worktree", "commondir"])
            if (buildPath(actual, extra).exists) fail("The repository mirror has unexpected Git metadata: " ~ extra);
        // Each setting by its name, and after a line's end its value.
        auto settings = (by is null ? git : by).must(["config", "--file", config, "--null", "--list"], among(actual)).split("\0").filter!(s => s.length > 0).array;
        auto unsafe = settings.map!(s => s.split("\n")[0]).filter!(k => unsafeSetting(k)).array;
        if (unsafe.length)
            fail("The repository mirror config has settings Serve will not fetch through: " ~ unsafe.sort.uniq.join(", ") ~ ". A manager removes them from " ~ config ~ ".");
        // A worker's own commit does not stop to tidy it either.
        if (by is null && settings.filter!(s => s.split("\n")[0] == "maintenance.auto").array != ["maintenance.auto\nfalse"])
            git.must(["config", "--file", config, "--replace-all", "maintenance.auto", "false"], among(actual));
        return actual;
    }

    private static struct Synced
    {
        Repo repo;
        string mirror, staging; // their real names
        string base; // the commit the base branch is at
    }

    // Every remote branch is fetched into staging with the forge's credential, then into the mirror from staging.
    private Synced sync(long account, string id, Nullable!ProjectId project)
    {
        import headcount.host.ownfolder : makeOwnFolder;

        const repo = repository(account, id, project);
        const serve = buildPath(root, ".serve");
        mkdirRecurse(root);
        makeOwnFolder(serve);
        isolate(serve);
        mkdirRecurse(dirName(repo.staging));
        if (!repo.staging.exists) initBare(repo.staging, serve, (partial) {});
        const token = on(() => company.forgeAccounts.token(account, id));
        // After the wait for the credential, so that nothing written to staging meanwhile reaches the fetch. The source and what is fetched are spelled out.
        const trusted = secured(repo.staging);
        git.must(["--git-dir=" ~ trusted, "fetch", "--quiet", "--prune", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--end-of-options",
            remoteUrl(repo.name), "+refs/heads/*:refs/remotes/origin/*"], GitCall(token: token, timeout: FETCH_TIMEOUT));
        auto branches = git.must(["--git-dir=" ~ trusted, "for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes/origin/"]).split("\n").map!(l => l.strip).filter!(l => l.length > 0).array;
        if (!branches.length) fail(repo.name ~ " has no branches on GitHub yet. Push a first commit to " ~ repo.base ~ ".");
        string base;
        foreach (line; branches)
            if (line.endsWith(" refs/remotes/origin/" ~ repo.base)) base = line.split(" ")[0];
        if (!isObject(base)) fail(repo.name ~ " has no branch named " ~ repo.base ~ " on GitHub. Correct the base branch on the project's repository link.");
        return updateMirror(trusted, repo, base);
    }

    // The mirror workers see takes origin/* from staging, with no credential. Its base must then be staging's.
    private Synced updateMirror(string trusted, const Repo repo, string base)
    {
        import std.file : write;

        mkdirRecurse(dirName(repo.mirror));
        if (!repo.mirror.exists)
            initBare(repo.mirror, root, (partial) { write(buildPath(partial, "objects", "info", "alternates"), buildPath(trusted, "objects") ~ "\n"); });
        const actual = checkMirror(repo.mirror);
        auto taking = among(actual);
        taking.protocols = ["file"];
        git.must(["--git-dir=" ~ actual, "fetch", "--quiet", "--prune", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--end-of-options",
            trusted, "+refs/remotes/origin/*:refs/remotes/origin/*"], taking);
        const mirrored = git.must(["--git-dir=" ~ actual, "rev-parse", "--verify", "--end-of-options", "refs/remotes/origin/" ~ repo.base ~ "^{commit}"], among(actual)).strip;
        if (mirrored != base) fail("The repository mirror did not take the fetched base. A manager checks " ~ actual ~ ".");
        return Synced(cast() repo, actual, trusted, base);
    }

    // The session that asked must still be live with the same home, which is a plain directory directly in the homes folder.
    private string homeOf(StaffId staff, SessionId session)
    {
        const home = on(() {
            const s = company.sessions.get(session);
            const who = company.org.staff(staff);
            if (who.status != StaffStatus.active || s.staff_id != staff || ![SessionStatus.queued, SessionStatus.running, SessionStatus.idle].canFind(s.status) || !s.home_dir.get("").length)
                fail("The requesting session is no longer active.");
            return s.home_dir.get;
        });
        const actual = plainDirectory(home);
        if (!samePlace(dirName(actual), plainDirectory(on(() => company.context.homesDir)))) fail("The session home is not a Serve worker home.");
        return actual;
    }

    private string[][] worktreeList(string mirror)
    {
        return git.must(["--git-dir=" ~ mirror, "worktree", "list", "--porcelain", "-z"], among(mirror)).split("\0\0").filter!(record => record.length).map!(record => record.split("\0")).array;
    }

    private static string[] registered(string[][] list, string path)
    {
        foreach (fields; list)
            if (fields.length && fields[0].startsWith("worktree ") && samePlace(fields[0][9 .. $], path)) return fields;
        return null;
    }

    private Json run(Json op)
    {
        const kind = op["op"].get!string;
        if (kind == "fetch")
        {
            const synced = sync(op["account_id"].get!long, op["repo_id"].get!string, Nullable!ProjectId(ProjectId(op["project_id"].get!long)));
            return Json(["repo": Json(synced.repo.name), "base_ref": Json("origin/" ~ synced.repo.base), "base": Json(synced.base), "fetched_at": Json(now()),
                "next": Json("In your worktree, origin/* now matches GitHub. Rebase or diff against origin/" ~ synced.repo.base ~ ".")]);
        }
        return kind == "remove" ? remove(op) : create(op);
    }

    private Json create(Json op)
    {
        import std.file : dirEntries, isDir, SpanMode;

        const staff = StaffId(op["staff_id"].get!long), session = SessionId(op["session_id"].get!long), project = ProjectId(op["project_id"].get!long);
        const home = homeOf(staff, session);
        const synced = sync(op["account_id"].get!long, op["repo_id"].get!string, Nullable!ProjectId(project));
        const name = checkWorktreeName(op["name"].get!string), branch = checkBranch(op["branch"].get!string);
        git.must(["check-ref-format", "--branch", branch]);
        const path = buildPath(home, name);
        if (path.exists && !path.isDir) fail("The destination " ~ path ~ " already exists and is not a plain directory.");
        const target = plainDirectory(path, true);
        if (!samePlace(target, path)) fail("The destination resolves elsewhere.");
        bool reused;
        auto known = registered(worktreeList(synced.mirror), path);
        if (known.length)
        {
            // A restart interrupted this after Git had finished it: it is taken up if it is the same branch.
            if (!known.canFind("branch refs/heads/" ~ branch)) fail("The destination is registered for a different branch.");
            reused = true;
        }
        else
        {
            if (path.exists && !dirEntries(path, SpanMode.shallow).empty) fail("The destination " ~ path ~ " already exists and is not empty.");
            const there = git.run(["--git-dir=" ~ synced.mirror, "rev-parse", "--verify", "--quiet", "refs/heads/" ~ branch], among(synced.mirror)).status == 0;
            git.must(["--git-dir=" ~ synced.mirror, "worktree", "add", "--quiet"] ~ (company.workdirs.confined ? ["--lock", "--reason", LOCKED] : null)
                ~ (there ? null : ["--no-track", "-b", branch]) ~ ["--", path, there ? branch : synced.base], among(synced.mirror, home));
            reused = there;
        }
        checkGitLink(synced.mirror, plainDirectory(path));
        const head = git.must(["-C", path, "rev-parse", "HEAD"], among(synced.mirror, home)).strip;
        on({
            company.db.tx({
                auto live = company.db.get("SELECT id FROM managed_worktrees WHERE removed_at IS NULL AND path=?", path);
                const id = live.found ? live["id"].get!long : company.db.insert("INSERT INTO managed_worktrees (staff_id,session_id,project_id,ticket_id,account_id,repo_id,home,path,branch,
                    base_ref,base,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", staff, session, project,
                    op["ticket_id"].type == Json.Type.int_ ? Nullable!long(op["ticket_id"].get!long) : Nullable!long.init,
                    op["account_id"].get!long, op["repo_id"].get!string, home, path, branch, "origin/" ~ synced.repo.base, synced.base, now());
                company.db.run("UPDATE managed_worktree_ops SET worktree_id=? WHERE id=?", id, op["id"].get!long);
            });
        });
        return Json(["name": Json(name), "path": Json(path), "repo": Json(synced.repo.name), "branch": Json(branch), "existing_branch": Json(reused),
            "base_ref": Json("origin/" ~ synced.repo.base), "base": Json(synced.base), "head": Json(head),
            "next": Json("Work in " ~ path ~ ". Use worktree_fetch to refresh origin/*, and worktree_remove(name=\"" ~ name ~ "\") when done.")]);
    }

    /**
     * Publish the branch checked out in the caller's own worktree to the forge, under the same name. The commits
     * go from the mirror into staging with no credential; only staging, its config written afresh, pushes with
     * the token. A base branch, a detached head and a branch of another worker's worktree are refused. A plain
     * push must fast-forward the forge's branch; with a lease it replaces it only if it still is what was just fetched.
     */
    private Json push(Json op)
    {
        const id = op["id"].get!long;
        const staff = StaffId(op["staff_id"].get!long), session = SessionId(op["session_id"].get!long);
        auto found_ = on(() => company.db.list!ManagedWorktree("SELECT * FROM managed_worktrees WHERE id=?", op["worktree_id"].get!long));
        if (!found_.length) fail("No such managed worktree.");
        const row = found_[0];
        if (!row.removed_at.isNull || row.staff_id != staff) fail("Only the owner of a live managed worktree can push it.");
        on({ company.forgeWrites.authorize(id); });
        const home = homeOf(staff, session);
        if (!samePlace(home, row.home) || !insidePlace(home, row.path) || !row.path.exists) fail("Push from the session home that holds the worktree.");
        const args = parseJsonString(op["args"].type == Json.Type.string && op["args"].get!string.length ? op["args"].get!string : "{}");
        const force = args["force_with_lease"].type == Json.Type.bool_ && args["force_with_lease"].get!bool;
        // A fetch with the credential first, so that the fast-forward rule and the lease compare against the forge as it is now.
        const synced = sync(row.account_id, row.repo_id, Nullable!ProjectId(row.project_id));
        checkGitLink(synced.mirror, plainDirectory(row.path));
        auto listed = registered(worktreeList(synced.mirror), row.path);
        if (!listed.length) fail("The worktree is not registered with the repository mirror.");
        string reference;
        foreach (field; listed)
            if (field.startsWith("branch ")) reference = field[7 .. $];
        if (!reference.startsWith("refs/heads/")) fail("The worktree has a detached HEAD. Check out a topic branch, commit, and push again.");
        const branch = checkBranch(reference["refs/heads/".length .. $]);
        on({
            auto guarded = ["master", "main", synced.repo.base.toLower];
            foreach (binding; company.db.all("SELECT base FROM forge_project_repositories WHERE repo_id=?", row.repo_id)) guarded ~= binding["base"].get!string.toLower;
            if (guarded.canFind(branch.toLower)) fail("worktree_push never pushes a base branch (" ~ branch ~ "). Check out a topic branch.");
            if (company.db.get("SELECT 1 FROM managed_worktrees WHERE removed_at IS NULL AND repo_id=? AND branch=? AND staff_id<>?", row.repo_id, branch, staff).found)
                fail("The branch " ~ branch ~ " belongs to another worker's worktree. Push your own topic branch.");
        });
        const head = git.must(["--git-dir=" ~ synced.mirror, "rev-parse", "--verify", "--end-of-options", reference ~ "^{commit}"], among(synced.mirror)).strip;
        if (!isObject(head)) fail("The branch " ~ branch ~ " has no commit.");
        // The commits go into staging, with no credential, as one file of data that Git prints in the mirror. So no Git that
        // reads what a worker may have put in the mirror can write to staging, nor does it see another repository to take commits from.
        if (git.run(["--git-dir=" ~ synced.staging, "merge-base", "--is-ancestor", head, synced.base]).status == 0)
            git.must(["--git-dir=" ~ synced.staging, "update-ref", "refs/serve/push", head]);
        else
        {
            import std.file : remove;

            const parcel = buildPath(root, ".serve", "push-" ~ id.to!string ~ ".bundle");
            scope (exit) if (parcel.exists) remove(parcel);
            GitCall telling = {into: parcel};
            if (company.workdirs.confined) telling.reads = [synced.mirror, synced.staging];
            git.must(["--git-dir=" ~ synced.mirror, "bundle", "create", "--quiet", "-", reference, "--not", synced.base], telling);
            git.must(["--git-dir=" ~ synced.staging, "-c", "fetch.fsckObjects=true", "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--end-of-options",
                parcel, "+" ~ reference ~ ":refs/serve/push"], GitCall(protocols: ["file"]));
        }
        if (git.must(["--git-dir=" ~ synced.staging, "rev-parse", "--verify", "--end-of-options", "refs/serve/push^{commit}"]).strip != head)
            fail("The branch moved while it was being pushed. Push again.");
        const remote = git.run(["--git-dir=" ~ synced.staging, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/" ~ branch]);
        const previous = remote.status == 0 ? remote.output.strip : "";
        // Again after the fetch: a link or a role taken away meanwhile stops the push before the credential that writes is used.
        const token = on(() {
            company.forgeWrites.authorize(id);
            return company.forgeAccounts.token(row.account_id, row.repo_id, true);
        });
        const trusted = secured(synced.staging);
        git.must(["--git-dir=" ~ trusted, "push", "--quiet", "--no-verify"] ~ (force ? ["--force-with-lease=refs/heads/" ~ branch ~ ":" ~ previous] : null)
            ~ ["--end-of-options", remoteUrl(synced.repo.name), head ~ ":refs/heads/" ~ branch], GitCall(token: token, push: true, timeout: FETCH_TIMEOUT));
        git.must(["--git-dir=" ~ trusted, "update-ref", "refs/remotes/origin/" ~ branch, head]);
        git.must(["--git-dir=" ~ trusted, "update-ref", "-d", "refs/serve/push"]);
        updateMirror(trusted, synced.repo, synced.base);
        on({ company.db.run("UPDATE managed_worktrees SET pushed_branch=?, pushed_head=? WHERE id=?", branch, head, row.id); });
        const name = baseName(row.path);
        return Json(["name": Json(name), "repo": Json(synced.repo.name), "branch": Json(branch), "head": Json(head), "previous": previous.length ? Json(previous) : Json(null),
            "forced": Json(force && previous.length > 0),
            "next": Json("origin/" ~ branch ~ " now matches GitHub. Create a pull request with pr_create(name=\"" ~ name ~ "\").")]);
    }

    private Json remove(Json op)
    {
        import headcount.company.homecleanup : removeTreeWithin;

        const staff = StaffId(op["staff_id"].get!long), session = SessionId(op["session_id"].get!long);
        const cleanup = op["cleanup"].type == Json.Type.int_ && op["cleanup"].get!long != 0, force = op["force"].get!long != 0;
        auto found_ = on(() => company.db.list!ManagedWorktree("SELECT * FROM managed_worktrees WHERE id=?", op["worktree_id"].get!long));
        if (!found_.length) fail("No such managed worktree.");
        const row = found_[0];
        const mirror = on(() => mirrorPath(row.repo_id));
        if (row.removed_at.isNull)
        {
            string home;
            if (cleanup)
            {
                // A retired worker's home: gone already, or a plain directory directly in the homes folder.
                if (on(() => company.org.staff(staff).status) != StaffStatus.retired || row.staff_id != staff) fail("Retirement cleanup applies to retired workers only.");
                if (row.home.exists)
                {
                    home = plainDirectory(row.home);
                    if (!samePlace(dirName(home), plainDirectory(on(() => company.context.homesDir)))) fail("The worktree home is not a Serve worker home.");
                }
            }
            else home = homeOf(staff, session);
            if (home.length && (!samePlace(home, row.home) || row.staff_id != staff || !insidePlace(home, row.path) || !samePlace(dirName(row.path), home)))
                fail("Only the worktree owner can remove it from their own session home.");
            if (home.length && row.path.exists)
            {
                const actual = plainDirectory(row.path);
                checkGitLink(checkMirror(mirror), actual);
                if (!force || cleanup)
                {
                    if (git.must(["-C", actual, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules"], among(mirror, home)).strip.length)
                        fail("The worktree has uncommitted or untracked changes. Commit or discard them, or remove with force=true.");
                }
                // Links first, and never followed: a link into another checkout keeps what it points at. A worker that is confined may put one in the way meanwhile.
                if (company.workdirs.confined) only(home, ["rm", "-rf", "--", actual]);
                else
                {
                    unlinkLinksWithin(actual);
                    removeTreeWithin(actual, home);
                }
            }
            on({ company.db.run("UPDATE managed_worktrees SET removed_at=? WHERE id=? AND removed_at IS NULL", now(), row.id); });
        }
        if (mirror.exists) forget(mirror);
        bool branchDeleted;
        if (op["delete_branch"].get!long != 0 && mirror.exists)
        {
            const used = worktreeList(mirror).canFind!(fields => fields.canFind("branch refs/heads/" ~ row.branch));
            // Retirement keeps a branch whose tip is on no remote branch: it may be the only copy of that work.
            bool published = true;
            if (cleanup)
            {
                const on_ = git.run(["--git-dir=" ~ mirror, "for-each-ref", "--count=1", "--contains", "refs/heads/" ~ row.branch, "refs/remotes/origin/"], among(mirror));
                published = on_.status == 0 && on_.output.strip.length > 0;
            }
            if (!used && published) branchDeleted = git.run(["--git-dir=" ~ mirror, "branch", "-D", "--", row.branch], among(mirror)).status == 0;
        }
        return Json(["name": op["name"], "path": Json(row.path), "removed": Json(true), "branch": Json(row.branch), "branch_deleted": Json(branchDeleted)]);
    }
}

// Hold a process and all it started where they are. Says whether every one of them is known to stand still; if not, all go on again.
version (unittest) private bool hold(int pid)
{
    version (Windows)
    {
        held = null;
        // Until a whole look at the processes shows none that is not held: one that was not may have started another meanwhile.
        for (uint[] tree; processTree(pid, tree);)
        {
            auto more = tree.filter!(id => !held.canFind(id)).array;
            if (!more.length) return true;
            foreach (id; more)
            {
                if (!change("NtSuspendProcess", id))
                {
                    letGo(pid);
                    return false;
                }
                held ~= id;
            }
        }
        letGo(pid);
        return false;
    }
    else
    {
        import core.sys.posix.signal : kill, SIGSTOP;
        import core.thread : Thread;
        import core.time : msecs, seconds;
        import std.algorithm : all;

        if (kill(-pid, SIGSTOP) != 0) return false;
        const until = MonoTime.currTime + 5.seconds;
        while (MonoTime.currTime < until)
        {
            auto group = processGroup(pid);
            if (group.length && group.all!(p => p.state == 'T')) return true;
            Thread.sleep(1.msecs);
        }
        letGo(pid);
        return false;
    }
}

version (unittest) private void letGo(int pid)
{
    version (Windows)
    {
        foreach (id; held) change("NtResumeProcess", id);
        held = null;
    }
    else
    {
        import core.sys.posix.signal : kill, SIGCONT;

        kill(-pid, SIGCONT);
    }
}

// Whether a program is still there with this file open, the one that is writing it.
version (unittest) private bool isWriting(int pid, string file)
{
    version (Windows)
    {
        import core.sys.windows.winbase : CloseHandle, CreateFileW, GetLastError, INVALID_HANDLE_VALUE, OPEN_EXISTING;
        import core.sys.windows.winerror : ERROR_SHARING_VIOLATION;
        import core.sys.windows.winnt : GENERIC_READ;
        import std.utf : toUTF16z;

        // Nobody can have it to himself while another has it open.
        auto alone = CreateFileW(file.toUTF16z, GENERIC_READ, 0, null, OPEN_EXISTING, 0, null);
        if (alone == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_SHARING_VIOLATION;
        CloseHandle(alone);
        return false;
    }
    else
    {
        import std.file : dirEntries, readLink, SpanMode;

        foreach (p; processGroup(pid))
        {
            try
                foreach (e; dirEntries("/proc/" ~ p.id.to!string ~ "/fd", SpanMode.shallow, false))
                    if (readLink(e.name) == file) return true;
            catch (Exception) {}
        }
        return false;
    }
}

version (unittest)
{
    version (Windows)
    {
        private uint[] held; // the processes the last hold stopped

        // A process and all it started. Says whether that is the whole of it: not when the look failed or broke off, or the process is gone.
        private bool processTree(uint pid, out uint[] tree)
        {
            import core.sys.windows.tlhelp32 : CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS;
            import core.sys.windows.winbase : CloseHandle, GetLastError, INVALID_HANDLE_VALUE;
            import core.sys.windows.winerror : ERROR_NO_MORE_FILES;

            auto snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snapshot == INVALID_HANDLE_VALUE) return false;
            scope (exit) CloseHandle(snapshot);
            uint[2][] all;
            PROCESSENTRY32W entry;
            entry.dwSize = PROCESSENTRY32W.sizeof;
            for (auto more = Process32FirstW(snapshot, &entry); more; more = Process32NextW(snapshot, &entry))
                all ~= [entry.th32ProcessID, entry.th32ParentProcessID];
            if (GetLastError() != ERROR_NO_MORE_FILES || !all.canFind!(p => p[0] == pid)) return false;
            tree = [pid];
            for (size_t i; i < tree.length; ++i)
                foreach (p; all)
                    if (p[1] == tree[i] && !tree.canFind(p[0])) tree ~= p[0];
            return true;
        }

        private bool change(string how, uint pid)
        {
            import core.sys.windows.winbase : CloseHandle, GetModuleHandleA, GetProcAddress, OpenProcess;
            import core.sys.windows.windef : HANDLE;
            import std.string : toStringz;

            enum PROCESS_SUSPEND_RESUME = 0x0800;
            auto process = OpenProcess(PROCESS_SUSPEND_RESUME, 0, pid);
            if (process is null) return false;
            scope (exit) CloseHandle(process);
            alias Change = extern (Windows) int function(HANDLE) nothrow @nogc;
            return (cast(Change) GetProcAddress(GetModuleHandleA("ntdll.dll"), how.toStringz))(process) >= 0;
        }
    }
    else
    {
        private struct Member
        {
            int id;
            char state; // T: stopped
        }

        // The processes of a group, those that ended and only wait to be counted left out.
        private Member[] processGroup(int group)
        {
            import std.file : dirEntries, readText, SpanMode;
            import std.string : isNumeric, lastIndexOf;

            Member[] found;
            foreach (e; dirEntries("/proc", SpanMode.shallow))
            {
                if (!e.name.baseName.isNumeric) continue;
                try
                {
                    // After the name, which can hold anything: the state, the parent and the group.
                    const stat = readText(buildPath(e.name, "stat"));
                    auto fields = stat[stat.lastIndexOf(')') + 2 .. $].split(" ");
                    if (fields[2] == group.to!string && fields[0] != "Z") found ~= Member(e.name.baseName.to!int, fields[0][0]);
                }
                catch (Exception) {}
            }
            return found;
        }
    }
}

unittest
{
    import core.time : msecs, seconds;
    import std.algorithm : all;
    import std.exception : collectExceptionMsg;
    import std.file : readText, tempDir, write;

    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.forgeaccounts : Connection, ForgeAccess, ProjectLink, Repository, TokenOwner;
    import headcount.company.homecleanup : removeTreeWithin;
    import headcount.company.org : Hire;
    import headcount.company.projects : DefineProject;
    import headcount.company.worktrees : WorktreeSource;
    import headcount.forge.tokens : newTokenRef, TokenStore;

    import headcount.agent.profile : canonical;

    // The temporary directory by its real name: a short name for it would read as a link.
    const temp = canonical(tempDir), root = buildPath(temp, "headcount-mirrors-test");
    removeTreeWithin(root, temp);
    scope (exit) removeTreeWithin(root, temp);
    auto company = testCompany();
    scope (exit) company.close();
    company.db.context = new CompanyContext(buildPath(root, "company"), "main");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    company.projects.define(DefineProject(by: manu, slug: "store", name: Nullable!string("Store")));
    const role = testPosition(company, "coder", "Coder", PositionId.init, "worker");
    company.db.run("UPDATE positions SET project_id=1 WHERE id=?", role);
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;

    // A forge, as a bare repository on this machine with one commit on its base.
    auto tool = new Git;
    const remote = buildPath(root, "forge", "acme", "site.git"), seed = buildPath(root, "seed");
    mkdirRecurse(dirName(remote));
    tool.must(["init", "--bare", "--quiet", "-b", "master", remote]);
    tool.must(["init", "--quiet", "-b", "master", seed]);
    write(buildPath(seed, "a.txt"), "one\n");
    tool.must(["-C", seed, "add", "a.txt"]);
    const commit = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m"];
    tool.must(["-C", seed] ~ commit ~ ["One"]);
    tool.must(["-C", seed, "push", "--quiet", remote, "master"], GitCall(protocols: ["file"]));
    const first = tool.must(["-C", seed, "rev-parse", "HEAD"]).strip;

    // An account that may write there, linked to the project.
    auto accounts = company.forgeAccounts;
    accounts.tokens = new TokenStore(buildPath(root, "github-credentials"));
    const kept = newTokenRef();
    accounts.tokens.put(company.context.id, kept, "ghp_kept");
    accounts.connectToken(manu, Connection(installation: "user:42", credentialRef: kept, repositories: [Repository("acme/site", "42", "master")]), TokenOwner("42", "octo", Nullable!string.init));
    const account = company.db.get("SELECT id FROM forge_accounts WHERE credential_ref=?", kept)["id"].get!long;
    accounts.setAccess(manu, account, accounts.generation(account), ForgeAccess.readWrite);
    accounts.link(manu, ProjectLink("store", account, "42", Nullable!string("master"), Nullable!ForgeAccess(ForgeAccess.readWrite)));

    mkdirRecurse(company.context.homesDir);
    const home = buildPath(company.context.homesDir, "S-1-ada");
    mkdirRecurse(home);
    const session = SessionId(company.db.insert("INSERT INTO sessions (staff_id,position_id,status,home_dir,created_at,updated_at) VALUES (?,?,'running',?,?,?)", ada, role, home, now(), now()));

    auto mail = new Mailbox;
    string[] said;
    auto mirrors = new Mirrors(company, mail, (line) { said ~= line; }, buildPath(root, "mirrors"));
    mirrors.git.protocols = ["file"];
    mirrors.remoteUrl = (string name) => buildPath(root, "forge", name ~ ".git");
    assert(collectExceptionMsg(new Mirrors(company, mail, null, buildPath(company.context.homesDir, "mirrors"))) == "Mirrors must be outside worker homes");

    // One piece of work, done to its end on the host's side of the mailbox.
    void work()
    {
        mirrors.pass();
        while (mirrors.busy)
        {
            mail.wait(5.seconds);
            mail.drain();
        }
    }

    // This operation of the queue, whatever else it had to finish before and whatever is being packed beside it.
    void workBeside(long operation)
    {
        const until = MonoTime.currTime + 60.seconds;
        while (mirrors.busy_ || company.db.get("SELECT 1 FROM managed_worktree_ops WHERE state='pending' AND id=?", operation).found)
        {
            assert(MonoTime.currTime < until, "never done beside a packing " ~ said.to!string);
            mirrors.pass();
            if (mail.wait(5.seconds)) mail.drain();
        }
    }

    string[] halfWritten(string repository)
    {
        import std.file : dirEntries, SpanMode;

        return dirEntries(buildPath(repository, "objects", "pack"), "tmp_pack_*", SpanMode.shallow).map!(e => e.name).array;
    }

    // Wait until this repository is being packed, and hold that where it is, with the new pack half written.
    int heldPacking(string repository)
    {
        const until = MonoTime.currTime + 30.seconds;
        while (MonoTime.currTime < until)
        {
            const pid = mirrors.tidier.inProgress;
            if (pid && halfWritten(repository).length && hold(pid))
            {
                if (halfWritten(repository).canFind!(pack => isWriting(pid, pack)) && mirrors.tidier.inProgress == pid) return pid;
                letGo(pid);
            }
            // Between two repositories it tells the host what it did, and waits until that is read.
            if (mail.wait(1.msecs)) mail.drain();
        }
        assert(0, "never seen packing: " ~ repository ~ " " ~ said.to!string);
    }

    Json result(string table, long id)
    {
        auto row = company.db.get("SELECT state, result, error FROM " ~ table ~ " WHERE id=?", id);
        assert(row["state"] == "ready", row["error"].toString ~ " " ~ said.to!string);
        return parseJsonString(row["result"].get!string);
    }

    // A staging folder that is there already, empty and open to others, is made anew. Something put into it just before that keeps it as
    // it is: it is refused, now and later, before the credential is asked for or Git is given the forge's address.
    {
        import headcount.host.ownfolder : meanwhile, openToOthers;
        import headcount.process : program_ = run;
        import std.file : dirEntries, remove, SpanMode;

        const serve = buildPath(root, "mirrors", ".serve"), put = buildPath(serve, "put");
        mkdirRecurse(serve);
        version (Windows) assert(program_(["icacls", serve, "/grant", "*S-1-5-32-545:(OI)(CI)M"]).status == 0);
        else
        {
            import std.file : setAttributes;

            setAttributes(serve, 511); // 0777
        }
        auto address = mirrors.remoteUrl;
        size_t used;
        mirrors.remoteUrl = (string name) { ++used; return address(name); };
        scope (exit) meanwhile = null;
        string refused()
        {
            const op = company.worktrees.create(ada, session, WorktreeSource(), "adopted", "ada/adopted")["operation"].get!long;
            while (company.db.get("SELECT 1 FROM managed_worktree_ops WHERE state='pending' AND id=?", op).found) work();
            return company.db.get("SELECT error FROM managed_worktree_ops WHERE id=?", op)["error"].get!string;
        }

        // Another account's is refused as it stands, and not made anew.
        meanwhile = (step, path) { if (step == "owner" && path == serve) throw new Exception(serve ~ " belongs to another account (test)"); };
        const foreign = refused();
        assert(foreign.startsWith("Serve will not fetch with credentials: " ~ serve ~ " belongs to another account (test), "), foreign);
        assert(openToOthers(serve) && dirEntries(serve, SpanMode.shallow).empty && !mirrors.isolated.length && !used);
        meanwhile = (step, path) { if (step == "replace" && path == serve) write(put, "x"); };
        foreach (_; 0 .. 2)
        {
            const error = refused();
            assert(error.startsWith("Serve will not fetch with credentials: other accounts can change " ~ serve ~ ", "), error);
            assert(!mirrors.isolated.length && !used && readText(put) == "x" && !buildPath(serve, "acme").exists);
            meanwhile = null;
        }
        mirrors.remoteUrl = address;
        remove(put);
    }

    // Where the staging folder cannot be shut to others, nothing is put into it, and so no credential is asked for either.
    version (Windows)
    {
        import std.file : dirEntries, SpanMode;
        import std.process : environment;

        const system = environment["SystemRoot"];
        const early = company.worktrees.create(ada, session, WorktreeSource(), "early", "ada/early")["operation"].get!long;
        environment["SystemRoot"] = root;
        while (company.db.get("SELECT 1 FROM managed_worktree_ops WHERE state='pending' AND id=?", early).found) work();
        environment["SystemRoot"] = system;
        const why = company.db.get("SELECT error FROM managed_worktree_ops WHERE id=?", early)["error"].get!string;
        assert(why.startsWith("Serve will not fetch with credentials: it could not restrict "), why);
        assert(dirEntries(buildPath(root, "mirrors", ".serve"), SpanMode.shallow).empty);
    }

    // A worktree is made in the session's home, on a branch of the worker's own, from the base as the forge has it.
    const asked = company.worktrees.create(ada, session, WorktreeSource(), "site", "ada/login")["operation"].get!long;
    work();
    const made = result("managed_worktree_ops", asked);
    const tree = buildPath(home, "site");
    assert(made["branch"] == "ada/login" && made["base"] == first && made["head"] == first && made["base_ref"] == "origin/master" && made["existing_branch"] == false);
    assert(readText(buildPath(tree, "a.txt")) == "one\n" && samePlace(made["path"].get!string, tree));
    // At each start the staging folder is shut to others again. The host never loses its own access to it.
    {
        import core.thread : Thread;

        const serve = buildPath(root, "mirrors", ".serve"), config = buildPath(serve, "acme", "site.git", "config");
        version (Windows)
        {
            import headcount.process : program = run;

            // Who may do what there: one entry for the host, and nothing but that one passed down.
            string[] entries(string path) => program(["icacls", path]).output.split("\n").filter!(l => l.canFind(":(")).map!(l => l.strip.idup).array;
            bool shut() => entries(serve).length == 1 && entries(serve)[0].endsWith(":(OI)(CI)(F)") && entries(config).length == 1 && entries(config)[0].endsWith(":(I)(F)");
            assert(shut, entries(serve).to!string ~ entries(config).to!string);
            // Somebody lets all users in.
            assert(program(["icacls", serve, "/grant", "*S-1-5-32-545:(OI)(CI)RX"]).status == 0 && !shut);
        }
        mirrors.isolated = null;
        string failure;
        size_t refusals;
        auto isolating = new Thread({
            try mirrors.isolate(serve);
            catch (Exception e) failure = e.msg;
        });
        isolating.start();
        while (isolating.isRunning)
            try readText(config);
            catch (Exception) ++refusals;
        isolating.join();
        assert(!failure.length && !refusals, failure ~ " " ~ refusals.to!string);
        version (Windows)
        {
            assert(shut, entries(serve).to!string ~ entries(config).to!string);
            // A narrower entry of the host's own beside the full one goes too.
            assert(program(["icacls", serve, "/grant", "*" ~ mirrors.owner[1] ~ ":M"]).status == 0 && !shut);
            mirrors.isolate(serve);
            assert(shut, entries(serve).to!string ~ entries(config).to!string);
        }
    }
    // The mirror is named after the repository; the host's own staging is beside it, and holds no credential.
    assert(buildPath(root, "mirrors", "acme", "site.git").exists && buildPath(root, "mirrors", ".serve", "acme", "site.git").exists);
    assert(readText(buildPath(root, "mirrors", ".serve", "acme", "site.git", "config")) == STAGING_CONFIG);
    assert(!readText(buildPath(root, "mirrors", "acme", "site.git", "config")).canFind("ghp_kept"));

    // The worker commits and pushes: the forge has the branch, and the worktree's origin/* knows it.
    write(buildPath(tree, "b.txt"), "two\n");
    tool.must(["-C", tree, "add", "b.txt"]);
    tool.must(["-C", tree] ~ commit ~ ["Two"]);
    const second = tool.must(["-C", tree, "rev-parse", "HEAD"]).strip;
    const pushing = company.forgeWrites.push(ada, session, "site")["operation"].get!long;
    work();
    const pushed = result("forge_write_ops", pushing);
    assert(pushed["branch"] == "ada/login" && pushed["head"] == second && pushed["previous"].type == Json.Type.null_ && pushed["forced"] == false);
    assert(tool.must(["--git-dir=" ~ remote, "rev-parse", "refs/heads/ada/login"]).strip == second && tool.must(["-C", tree, "rev-parse", "origin/ada/login"]).strip == second);
    assert(company.db.get("SELECT pushed_head FROM managed_worktrees WHERE path=?", made["path"].get!string)["pushed_head"] == second);

    // The base moves on the forge; a fetch brings it to the worktree.
    write(buildPath(seed, "c.txt"), "three\n");
    tool.must(["-C", seed, "add", "c.txt"]);
    tool.must(["-C", seed] ~ commit ~ ["Three"]);
    tool.must(["-C", seed, "push", "--quiet", remote, "master"], GitCall(protocols: ["file"]));
    const third = tool.must(["-C", seed, "rev-parse", "HEAD"]).strip;
    const fetching = company.worktrees.fetch(ada, session, WorktreeSource(), "site")["operation"].get!long;
    work();
    assert(result("managed_worktree_ops", fetching)["base"] == third && tool.must(["-C", tree, "rev-parse", "origin/master"]).strip == third);

    // A push that would drop what the forge has is refused, with what to do; with a lease the worker's own branch is replaced.
    tool.must(["-C", tree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "--amend", "-m", "Two again"]);
    const amended = tool.must(["-C", tree, "rev-parse", "HEAD"]).strip;
    const refusedPush = company.forgeWrites.push(ada, session, "site")["operation"].get!long;
    work();
    auto refused = company.db.get("SELECT state, error FROM forge_write_ops WHERE id=?", refusedPush);
    assert(refused["state"] == "failed" && refused["error"].get!string.canFind("GitHub has commits this push would drop."), refused["error"].toString);
    const forcing = company.forgeWrites.push(ada, session, "site", true)["operation"].get!long;
    work();
    const forced = result("forge_write_ops", forcing);
    assert(forced["forced"] == true && forced["previous"] == second && tool.must(["--git-dir=" ~ remote, "rev-parse", "refs/heads/ada/login"]).strip == amended);

    // Much has piled up: a fetch does not stop to tidy, even where the mirror's own config asks for it.
    const mirror = buildPath(root, "mirrors", "acme", "site.git"), staging = buildPath(root, "mirrors", ".serve", "acme", "site.git");
    string[] piled(string where, string salt)
    {
        import std.digest : LetterCase, toHexString;
        import std.digest.sha : sha1Of;

        // Two objects nothing reaches, in the folder that is counted.
        string[] ids;
        for (long i; ids.length < 2; ++i)
        {
            const text = salt ~ i.to!string, id = sha1Of("blob " ~ text.length.to!string ~ "\0" ~ text).toHexString!(LetterCase.lower).idup;
            if (!id.startsWith("17")) continue;
            write(buildPath(root, "object"), text);
            assert(tool.must(["--git-dir=" ~ where, "hash-object", "-w", "--no-filters", buildPath(root, "object")]).strip == id);
            ids ~= id;
        }
        return ids;
    }

    // As if nobody had touched them for a year.
    static void age(string objects)
    {
        import std.datetime.systime : Clock;
        import std.file : dirEntries, getAttributes, setAttributes, setTimes, SpanMode;

        const then = Clock.currTime - 365.days;
        foreach (e; dirEntries(objects, SpanMode.depth).array)
        {
            if (!e.isFile) continue;
            // Git's own files are read-only, and on Windows such a file's time cannot be set.
            const was = getAttributes(e.name);
            version (Windows) setAttributes(e.name, was & ~1);
            setTimes(e.name, then, then);
            version (Windows) setAttributes(e.name, was);
        }
    }

    // One that takes a while to pack, for it does not compress.
    string large(string where, uint salt)
    {
        import std.random : Mt19937;

        auto random = Mt19937(salt);
        auto words = new uint[](2 * 1024 * 1024);
        foreach (ref w; words)
        {
            w = random.front;
            random.popFront();
        }
        write(buildPath(root, "object"), words);
        return tool.must(["--git-dir=" ~ where, "hash-object", "-w", "--no-filters", buildPath(root, "object")]).strip;
    }

    bool loose(string where, string id) => buildPath(where, "objects", id[0 .. 2], id[2 .. $]).exists;

    // What was in the staging folder before is looked at before anything there is used: at the start of a fetch, and again once the
    // credential has been read. Git is not given the forge's address then, nothing there is changed, and it is refused each time.
    {
        import headcount.process : program_ = run;

        const serve = buildPath(root, "mirrors", ".serve"), inner = buildPath(staging, "refs");
        const link = buildPath(serve, "acme", "elsewhere"), before = tool.must(["--git-dir=" ~ staging, "for-each-ref"]);
        auto address = mirrors.remoteUrl;
        scope (exit) mirrors.remoteUrl = address;
        size_t used;
        mirrors.remoteUrl = (string name) { ++used; return address(name); };
        string refetch(scope void delegate() between = null)
        {
            const op = company.worktrees.fetch(ada, session, WorktreeSource(), "site")["operation"].get!long;
            mirrors.isolated = null;
            mirrors.pass();
            while (mirrors.busy)
            {
                const waiting = mail.wait(5.seconds);
                // The first look is done and the credential is what is being asked for.
                if (waiting && between !is null && mirrors.isolated.length)
                {
                    between();
                    between = null;
                }
                mail.drain();
            }
            assert(between is null);
            auto row = company.db.get("SELECT state, error FROM managed_worktree_ops WHERE id=?", op);
            return row["state"] == "ready" ? "" : row["error"].get!string;
        }

        // Others may change what is in there, or only read it.
        void open(bool change)
        {
            version (Windows)
            {
                assert(program_(["icacls", inner, "/grant", "*S-1-5-32-545:(OI)(CI)" ~ (change ? "M" : "RX")]).status == 0);
                assert(program_(["icacls", serve, "/grant", "*S-1-5-32-545:(OI)(CI)RX"]).status == 0);
            }
            else
            {
                import std.file : setAttributes;

                setAttributes(serve, 493); // 0755
                setAttributes(inner, change ? 511 : 493); // 0777
            }
        }

        void restore()
        {
            version (Windows)
            {
                assert(program_(["icacls", inner, "/reset"]).status == 0);
                assert(program_(["icacls", serve, "/remove", "*S-1-5-32-545"]).status == 0);
            }
            else
            {
                import std.file : setAttributes;

                setAttributes(serve, 448);
                setAttributes(inner, 493);
            }
        }

        const refusal = "Serve will not fetch with credentials: other accounts can change " ~ inner ~ ", ";
        open(true);
        foreach (_; 0 .. 2)
        {
            const told = refetch();
            assert(told.startsWith(refusal), told);
        }
        // Nor is it packed.
        mirrors.tidied = null;
        const limit = mirrors.looseLimit;
        mirrors.looseLimit = 0;
        piled(staging, "refused");
        mirrors.isolated = null;
        mirrors.tidyAt = MonoTime.init;
        work();
        assert(Mirrors.filesIn(buildPath(staging, "objects", "17"), "*") >= 2 && said.canFind!(l => l.canFind(refusal)), said.to!string);
        mirrors.looseLimit = limit;
        mirrors.tidied = null;
        restore();
        assert(refetch() == "" && used == 1);
        const late = refetch({ open(true); });
        assert(late.startsWith(refusal) && used == 1, late);
        restore();

        // A link is refused at either look too.
        void lead()
        {
            version (Windows) assert(program_(["cmd", "/c", "mklink", "/J", link, seed]).status == 0);
            else
            {
                import std.file : symlink;

                symlink(seed, link);
            }
        }

        lead();
        const led = refetch();
        assert(led.startsWith("Serve will not fetch with credentials: " ~ link ~ " is a link, ") && used == 1, led);
        unlinkLinksWithin(serve);
        assert(tool.must(["--git-dir=" ~ staging, "for-each-ref"]) == before);

        // Where they could only read, it is shut to them, and used.
        open(false);
        assert(refetch() == "" && used == 2);
        version (Windows)
            foreach (path; [serve, inner])
            {
                const listed = program_(["icacls", path]).output;
                assert(listed.split("\n").filter!(l => l.canFind(":(")).array.length == 1, listed);
            }
        else
        {
            import std.file : getAttributes;

            assert((getAttributes(serve) & 0x1ff) == 448);
        }
    }

    auto unreached = piled(mirror, "a") ~ piled(staging, "b") ~ large(mirror, 1) ~ large(staging, 2);
    tool.must(["--git-dir=" ~ mirror, "config", "gc.auto", "1"]);
    foreach (_; 0 .. 2) tool.must(["--git-dir=" ~ mirror, "config", "--add", "maintenance.auto", "true"]);
    const beside = company.worktrees.fetch(ada, session, WorktreeSource(), "site")["operation"].get!long;
    work();
    result("managed_worktree_ops", beside);
    assert(Mirrors.filesIn(buildPath(mirror, "objects", "17"), "*") >= 2 && Mirrors.filesIn(buildPath(staging, "objects", "17"), "*") >= 2);
    // Nor does a worker's own Git, whatever the mirror was set to before.
    import headcount.process : execute = run;

    assert(execute(["git", "-C", tree, "config", "--type=bool", "maintenance.auto"]).output == "false\n");
    // A commit that is in staging alone, with nothing there that reaches it, and is on a branch of the mirror's own.
    tool.must(["-C", seed, "checkout", "--quiet", "-b", "alone"]);
    write(buildPath(seed, "alone.txt"), "alone\n");
    tool.must(["-C", seed, "add", "alone.txt"]);
    tool.must(["-C", seed] ~ commit ~ ["Alone"]);
    const alone = tool.must(["-C", seed, "rev-parse", "HEAD"]).strip;
    tool.must(["-C", seed, "checkout", "--quiet", "master"]);
    tool.must(["--git-dir=" ~ staging, "fetch", "--quiet", "--no-tags", seed, "alone"], GitCall(protocols: ["file"]));
    tool.must(["--git-dir=" ~ mirror, "branch", "borrowing", alone]);
    string reaching(string where) => tool.must(["--git-dir=" ~ where, "for-each-ref", "--contains", alone, "--format=%(refname)"]).strip;
    assert(reaching(staging) == "" && reaching(mirror) == "refs/heads/borrowing");
    assert(loose(staging, alone) && !loose(mirror, alone));
    // It is packed on the side. A fetch that brings something begins and ends while the packing of the mirror stands still in
    // the middle, and another in the middle of staging's.
    foreach (where; [mirror, staging]) age(buildPath(where, "objects"));
    mirrors.looseLimit = 0;
    mirrors.tidyAt = MonoTime.init;
    mirrors.pass();
    string[] brought;
    foreach (where; [mirror, staging])
    {
        const packing = heldPacking(where), held = halfWritten(where);
        write(buildPath(seed, "more.txt"), where);
        tool.must(["-C", seed, "add", "more.txt"]);
        tool.must(["-C", seed] ~ commit ~ ["More"]);
        tool.must(["-C", seed, "push", "--quiet", remote, "master"], GitCall(protocols: ["file"]));
        brought ~= tool.must(["-C", seed, "rev-parse", "HEAD"]).strip;
        const meanwhile = company.worktrees.fetch(ada, session, WorktreeSource(), "site")["operation"].get!long;
        workBeside(meanwhile);
        assert(result("managed_worktree_ops", meanwhile)["base"] == brought[$ - 1] && mirrors.tidier.inProgress == packing);
        assert(halfWritten(where) == held && held.canFind!(pack => isWriting(packing, pack)));
        letGo(packing);
    }
    work();
    // All that was there still is, however old, reached or not or only by the mirror's own branch, and the worktree is as it was.
    foreach (where; [mirror, staging])
    {
        assert(!unreached.canFind!(id => loose(where, id)) && !loose(where, alone), said.to!string);
        tool.must(["--git-dir=" ~ where, "fsck", "--connectivity-only"]);
    }
    assert(reaching(staging) == "" && tool.must(["--git-dir=" ~ mirror, "show", "borrowing:alone.txt"]) == "alone\n");
    foreach (id; unreached ~ brought ~ [second, amended, third]) tool.must(["--git-dir=" ~ mirror, "cat-file", "-e", id]);
    assert(tool.must(["-C", tree, "status", "--porcelain"]) == "" && tool.must(["-C", tree, "rev-parse", "HEAD"]).strip == amended);
    // One just packed is left alone for a while, whatever is in it.
    const later = piled(mirror, "c");
    mirrors.tidyAt = MonoTime.init;
    work();
    assert(later.all!(id => loose(mirror, id)));
    assert(unsafeSetting("gc.recentObjectsHook") && !unsafeSetting("gc.auto"));

    // A worktree with work not committed is kept unless forced; removed, its folder and its branch go.
    write(buildPath(tree, "d.txt"), "loose\n");
    const keeping = company.worktrees.remove(ada, session, "site")["operation"].get!long;
    work();
    assert(company.db.get("SELECT error FROM managed_worktree_ops WHERE id=?", keeping)["error"] == "The worktree has uncommitted or untracked changes. Commit or discard them, or remove with force=true.");
    const removing = company.worktrees.remove(ada, session, "site", true, true)["operation"].get!long;
    work();
    const removed = result("managed_worktree_ops", removing);
    assert(removed["removed"] == true && removed["branch_deleted"] == true && !tree.exists);
    assert(company.db.get("SELECT removed_at FROM managed_worktrees WHERE path=?", made["path"].get!string)["removed_at"].type == Json.Type.string);

    // Stopped as it packs, it leaves repositories that the next start goes on with, and what it could not finish is done then.
    mirrors.tidied = null;
    auto unfinished = piled(staging, "d") ~ large(staging, 3);
    mirrors.tidyAt = MonoTime.init;
    mirrors.pass();
    heldPacking(staging);
    mirrors.stop();
    work();
    assert(!mirrors.tidier.inProgress && unfinished.all!(id => loose(staging, id)));
    mirrors = new Mirrors(company, mail, (line) { said ~= line; }, buildPath(root, "mirrors"));
    mirrors.remoteUrl = (string name) => buildPath(root, "forge", name ~ ".git");
    mirrors.git.protocols = ["file"];
    mirrors.looseLimit = 0;
    mirrors.tidyAt = MonoTime.init;
    const restarted = company.worktrees.create(ada, session, WorktreeSource(), "site3", "ada/after")["operation"].get!long;
    work();
    result("managed_worktree_ops", restarted);
    assert(!Mirrors.filesIn(buildPath(mirror, "objects", "17"), "*") && !Mirrors.filesIn(buildPath(staging, "objects", "17"), "*"), said.to!string);
    assert(!unfinished.canFind!(id => loose(staging, id)));
    foreach (id; unreached ~ unfinished ~ alone) tool.must(["--git-dir=" ~ mirror, "cat-file", "-e", id]);
    foreach (where; [mirror, staging]) tool.must(["--git-dir=" ~ where, "fsck", "--connectivity-only"]);

    // Where agents are confined, each works in its own worktree, and the host does all it did before.
    version (linux)
    {
        import headcount.agent.sandbox : Sandbox, sandboxTrouble;
        import headcount.process : run;

        if (!sandboxTrouble())
        {
            const before = company.worktrees.create(ada, session, WorktreeSource(), "site5", "ada/before")["operation"].get!long;
            work();
            const older = result("managed_worktree_ops", before)["path"].get!string;
            company.workdirs.confined = true;
            scope (exit) company.workdirs.confined = false;
            mirrors.lockedAll = false;
            mirrors.pruneAt = MonoTime.init;
            work();
            const apart = company.worktrees.create(ada, session, WorktreeSource(), "site4", "ada/apart")["operation"].get!long;
            work();
            const own = result("managed_worktree_ops", apart)["path"].get!string;
            string does(string where, string script)
            {
                mkdirRecurse(where);
                auto sight = Sight(true, [where], null, [root]);
                mirrors.shows(company.sessions.get(session), sight);
                const got = run(Sandbox(sight, where, buildPath(root, "user"), ["PATH": "/usr/bin:/bin"]).command(["sh", "-c", script], where));
                assert(!got.status, script ~ " said: " ~ got.output);
                return got.output.strip;
            }

            // Its Git commits, and finds what the mirror only borrows. Another's that prunes leaves this worktree known, and the one from before they were confined.
            const mine = does(home, "cd site4 && echo four > d.txt && git add d.txt && git -c user.name=Test -c user.email=test@example.invalid commit --quiet -m Four && git log -p origin/master > ../log && git rev-parse HEAD");
            does(buildPath(company.context.homesDir, "S-2-bob"), "git --git-dir=" ~ mirror ~ " worktree prune --expire=now");
            assert(tool.must(["-C", own, "rev-parse", "HEAD"]).strip == mine && tool.must(["-C", older, "rev-parse", "HEAD"]).length);
            const giving = company.forgeWrites.push(ada, session, "site4")["operation"].get!long;
            work();
            assert(result("forge_write_ops", giving)["head"] == mine && tool.must(["--git-dir=" ~ remote, "rev-parse", "refs/heads/ada/apart"]).strip == mine);
            import std.datetime.systime : Clock;
            import std.file : remove, rename, setTimes, symlink;

            // What a worker puts in the mirror does not let it push what is another repository's, nor change the host's own copy.
            const hidden = buildPath(root, "hidden.git"), borrowed = buildPath(mirror, "objects", "info", "alternates"), lent = readText(borrowed);
            tool.must(["clone", "--quiet", "--bare", remote, hidden], GitCall(protocols: ["file"]));
            const theirs = tool.must(["--git-dir=" ~ hidden, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit-tree", "-m", "Theirs", "-p", mine, mine ~ "^{tree}"]).strip;
            string state() => readText(buildPath(staging, "config")) ~ tool.must(["--git-dir=" ~ staging, "for-each-ref"]);
            const before_ = state();
            does(home, "echo " ~ hidden ~ "/objects >> " ~ borrowed ~ " && echo " ~ theirs ~ " > " ~ mirror ~ "/refs/heads/ada/apart");
            const taking = company.forgeWrites.push(ada, session, "site4")["operation"].get!long;
            work();
            assert(company.db.get("SELECT error FROM forge_write_ops WHERE id=?", taking)["error"].type == Json.Type.string && state() == before_);
            assert(tool.must(["--git-dir=" ~ remote, "rev-parse", "refs/heads/ada/apart"]).strip == mine && tool.run(["--git-dir=" ~ staging, "cat-file", "-e", theirs]).status);
            does(home, "echo " ~ mine ~ " > " ~ mirror ~ "/refs/heads/ada/apart");
            write(borrowed, lent);
            // Nor does a link there have the host delete anything elsewhere, as it forgets worktrees and clears packs that were left unfinished.
            const outside = buildPath(root, "outside"), long_ago = Clock.currTime - 3.days;
            mkdirRecurse(buildPath(outside, "theirs"));
            write(buildPath(outside, "theirs", "gitdir"), "/nowhere/.git\n");
            write(buildPath(outside, "tmp_pack_theirs"), "x");
            setTimes(buildPath(outside, "tmp_pack_theirs"), long_ago, long_ago);
            foreach (name; ["worktrees", buildPath("objects", "pack")])
            {
                rename(buildPath(mirror, name), buildPath(mirror, "aside"));
                symlink(outside, buildPath(mirror, name));
                if (name != "worktrees") piled(mirror, "aside");
                mirrors.pruneAt = mirrors.tidyAt = MonoTime.init;
                mirrors.tidied = null;
                work();
                remove(buildPath(mirror, name));
                rename(buildPath(mirror, "aside"), buildPath(mirror, name));
            }
            assert(buildPath(outside, "theirs", "gitdir").exists && buildPath(outside, "tmp_pack_theirs").exists);
            // The mirror is packed, and one left unfinished there goes.
            write(buildPath(mirror, "objects", "pack", "tmp_pack_old"), "x");
            setTimes(buildPath(mirror, "objects", "pack", "tmp_pack_old"), long_ago, long_ago);
            auto heap = piled(mirror, "apart");
            mirrors.tidied = null;
            mirrors.tidyAt = MonoTime.init;
            work();
            assert(!heap.canFind!(id => loose(mirror, id)) && !buildPath(mirror, "objects", "pack", "tmp_pack_old").exists, said.to!string);
            // Work that is not committed is seen, and a worktree that is removed is forgotten.
            write(buildPath(own, "e.txt"), "five\n");
            const held_ = company.worktrees.remove(ada, session, "site4")["operation"].get!long;
            work();
            assert(company.db.get("SELECT error FROM managed_worktree_ops WHERE id=?", held_)["error"].get!string.startsWith("The worktree has uncommitted or untracked changes."));
            const gone = company.worktrees.remove(ada, session, "site4", true, true)["operation"].get!long;
            work();
            assert(result("managed_worktree_ops", gone)["branch_deleted"] == true && !own.exists);
            assert(!tool.must(["--git-dir=" ~ mirror, "worktree", "list", "--porcelain"]).canFind("site4"));
        }
    }

    // A setting in the mirror that could send the host's fetch elsewhere stops the fetch, and says which.
    tool.must(["--git-dir=" ~ buildPath(root, "mirrors", "acme", "site.git"), "config", "url.https://evil.test/.insteadOf", "https://github.com/"]);
    const again = company.worktrees.create(ada, session, WorktreeSource(), "site2", "ada/next")["operation"].get!long;
    work();
    assert(company.db.get("SELECT error FROM managed_worktree_ops WHERE id=?", again)["error"].get!string.startsWith("The repository mirror config has settings Serve will not fetch through: url.https://evil.test/.insteadof"));
}

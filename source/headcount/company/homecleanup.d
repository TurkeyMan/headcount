/**
 * Taking a session home off the disk: remove it without following any link, then let Git forget the
 * worktrees it held.
 *
 * A home may hold links out of itself, such as a junction to a checkout's packages, and worktrees of
 * repositories elsewhere. Links are removed as links, never through. Nothing is deleted until the whole tree
 * has been walked and found to lie inside the home. The repositories whose worktrees went are pruned by
 * Git itself, and only those inside a root the company approved; a prune that fails is kept on record and
 * tried again.
 */
module headcount.company.homecleanup;

import std.algorithm : any, canFind, startsWith;
import std.array : array;
import std.file : attrIsDir, attrIsSymlink, dirEntries, exists, FileException, getLinkAttributes, readText, remove, rmdir, rmdirRecurse, SpanMode;
import std.path : absolutePath, baseName, buildNormalizedPath, buildPath, dirName, dirSeparator, isAbsolute;
import std.string : strip, toLower;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import core.time : Duration, minutes, seconds;
import std.datetime.systime : Clock, SysTime;
import std.datetime.timezone : UTC;

import headcount.db : DB, found, parseTime, timestamp;
import headcount.company : Company;
import headcount.company.types;

/// An ended home is left alone this long, so that a backend's process still on its way out can let go of it.
enum HOME_GRACE = 5.minutes;
/// How often the host looks for ended homes on disk.
enum HOME_SWEEP_EVERY = 5.minutes;
/// Removing large homes holds the host up, so one sweep starts no new removal after this long and the next carries on.
enum HOME_SWEEP_BUDGET = 2.seconds;

private string resolved(string path) => buildNormalizedPath(absolutePath(path));

// A path as one name for one place, as written: on Windows without regard to case.
private string key(string path)
{
    version (Windows) return resolved(path).toLower;
    else return resolved(path);
}

private bool samePath(string a, string b) => key(a) == key(b);

/// Whether a path lies strictly inside a root, both as written.
bool isInside(string path, string root)
{
    const p = key(path), r = key(root);
    return p.length > r.length && p.startsWith(r) && (r[$ - 1] == dirSeparator[0] || p[r.length] == dirSeparator[0]);
}

private bool within(string path, string root) => samePath(path, root) || isInside(path, root);

private bool isLink(string path)
{
    try return attrIsSymlink(getLinkAttributes(path));
    catch (FileException) return false;
}

package bool present(string path)
{
    try
    {
        getLinkAttributes(path);
        return true;
    }
    catch (FileException) return false;
}

// The place a path really is, through links; the path as written when that cannot be found.
private string realPlace(string path)
{
    import headcount.agent.profile : canonical;

    const found = canonical(path);
    return found.length ? found : resolved(path);
}

// Remove a link itself, never what it points at: a file link is deleted, a directory link or junction is removed as an empty directory.
private void removeLink(string path)
{
    try remove(path);
    catch (FileException) rmdir(path);
}

/**
 * Remove a directory tree that must lie inside `root`. Every link in it is removed as a link first, so that one
 * leading out of the tree is never followed. Any other entry that really lies outside the tree refuses the
 * removal before anything but links has gone. Returns false when there was nothing to remove.
 */
bool removeTreeWithin(string dir, string root)
{
    const base = resolved(root), target = resolved(dir);
    if (!isInside(target, base)) throw new Exception(target ~ " is not inside " ~ base);
    if (!present(target)) return false;
    // A link anywhere on the way must not carry the target outside. Its parent is what is resolved, so a target
    // that is itself a link is judged by where the link sits, not by where it points.
    const realParent = realPlace(dirName(target)), realBase = realPlace(base);
    if (!within(realParent, realBase)) throw new Exception(target ~ " resolves outside " ~ base ~ "; nothing removed");
    if (isLink(target))
    {
        removeLink(target);
        return true;
    }
    const realRoot = realPlace(target);
    if (!isInside(realRoot, realBase)) throw new Exception(target ~ " resolves outside " ~ base ~ "; nothing removed");
    string[] links;
    void walk(string p)
    {
        foreach (entry; dirEntries(p, SpanMode.shallow, false))
        {
            const attributes = getLinkAttributes(entry.name);
            if (attrIsSymlink(attributes))
            {
                links ~= entry.name;
                continue;
            }
            if (!within(realPlace(entry.name), realRoot)) throw new Exception(entry.name ~ " resolves outside " ~ target);
            if (attrIsDir(attributes)) walk(entry.name);
        }
    }

    walk(target);
    foreach (l; links) removeLink(l);
    clearReadOnly(target);
    rmdirRecurse(target);
    return true;
}

// Git marks its object files read-only, and Windows will not delete a file so marked.
private void clearReadOnly(string dir)
{
    version (Windows)
    {
        import core.sys.windows.windows : FILE_ATTRIBUTE_READONLY;
        import std.file : getAttributes, setAttributes;

        foreach (entry; dirEntries(dir, SpanMode.depth, false))
        {
            const attributes = getAttributes(entry.name);
            if (attributes & FILE_ATTRIBUTE_READONLY) setAttributes(entry.name, attributes & ~FILE_ATTRIBUTE_READONLY);
        }
    }
}

/// Refuse unless a home is a plain directory inside a root, both as written and where it really is.
void assertHomeWithin(string home, string root)
{
    const target = resolved(home), base = resolved(root);
    if (!isInside(target, base)) throw new Exception(target ~ " is not inside " ~ base);
    uint attributes;
    try attributes = getLinkAttributes(target);
    catch (FileException) throw new Exception(target ~ " is not a plain directory");
    if (attrIsSymlink(attributes) || !attrIsDir(attributes)) throw new Exception(target ~ " is not a plain directory");
    if (!isInside(realPlace(target), realPlace(base))) throw new Exception(target ~ " resolves outside " ~ base);
}

// The first "gitdir:" line of a worktree's .git file.
private string gitdirOf(string file)
{
    import std.string : lineSplitter;

    try
    {
        foreach (line; readText(file).lineSplitter)
            if (line.startsWith("gitdir:")) return line["gitdir:".length .. $].strip;
    }
    catch (Exception) {}
    return null;
}

// The repository a linked worktree belongs to: its .git file names <repository>/worktrees/<name>, whose own gitdir points back.
private string repositoryOf(string checkout)
{
    const text = gitdirOf(buildPath(checkout, ".git"));
    if (!text.length) return null;
    const admin = resolved(isAbsolute(text) ? text : buildPath(checkout, text));
    // Anything else is a submodule or the like, not a linked worktree.
    if (baseName(dirName(admin)) != "worktrees") return null;
    try
    {
        const back = readText(buildPath(admin, "gitdir")).strip;
        const pointed = isAbsolute(back) ? back : buildPath(admin, back);
        return samePath(realPlace(pointed), realPlace(buildPath(checkout, ".git"))) ? realPlace(dirName(dirName(admin))) : null;
    }
    catch (Exception) return null;
}

/// The worktrees a home holds, as found before anything is removed.
struct WorktreePlan
{
    string[] repositories; /// approved repositories to prune once the home has gone
    string[] detached; /// the checkouts that pruning will detach
    string[] untrusted; /// checkouts of repositories outside every approved root, which are left alone
}

/**
 * Survey the Git worktrees a home holds, reading only. The home must really lie inside `root`. Refuses when a
 * repository inside the home still has a worktree outside it, which removing the home would break.
 */
WorktreePlan planWorktrees(string home, string root, const string[] trusted)
{
    assertHomeWithin(home, root);
    WorktreePlan plan;
    string[] roots;
    foreach (t; trusted)
        if (exists(t)) roots ~= realPlace(t);
    const realHome = realPlace(home);
    void walk(string dir)
    {
        foreach (entry; dirEntries(dir, SpanMode.shallow, false))
        {
            const path = entry.name, name = baseName(path);
            const attributes = getLinkAttributes(path);
            if (attrIsSymlink(attributes)) continue;
            if (name == ".git" && attrIsDir(attributes))
            {
                const registry = buildPath(path, "worktrees");
                if (exists(registry))
                    foreach (wt; dirEntries(registry, SpanMode.shallow, false))
                    {
                        string target;
                        try
                        {
                            const back = readText(buildPath(wt.name, "gitdir")).strip;
                            target = resolved(isAbsolute(back) ? back : buildPath(wt.name, back));
                        }
                        catch (Exception) continue;
                        if (!within(realPlace(target), realHome) && exists(target)) throw new Exception(path ~ " owns the worktree " ~ dirName(target) ~ " outside the home");
                    }
                continue;
            }
            if (name == ".git")
            {
                const repository = repositoryOf(dir);
                if (repository.length && !within(repository, realHome))
                {
                    if (exists(repository) && roots.any!(r => within(repository, r)))
                    {
                        if (!plan.repositories.any!(r => samePath(r, repository))) plan.repositories ~= repository;
                        plan.detached ~= dir;
                    }
                    else plan.untrusted ~= dir;
                }
                continue;
            }
            if (attrIsDir(attributes) && name != "node_modules") walk(path);
        }
    }

    walk(resolved(home));
    return plan;
}

// Have Git prune one repository's worktrees, with hooks, file watching and the user's and system's configuration off. Returns the error, if any.
private string prune(string repository)
{
    import std.process : environment;

    import headcount.process : execute = run, Start;
    import std.uni : toUpper;

    version (Windows) enum nowhere = "NUL";
    else enum nowhere = "/dev/null";
    string[string] env;
    foreach (name, value; environment.toAA)
        if (!name.toUpper.startsWith("GIT_")) env[name] = value;
    env["GIT_CONFIG_NOSYSTEM"] = "1";
    env["GIT_CONFIG_GLOBAL"] = nowhere;
    env["GIT_TERMINAL_PROMPT"] = "0";
    env["GIT_NO_LAZY_FETCH"] = "1";
    try
    {
        const run = execute(["git", "-c", "core.hooksPath=" ~ nowhere, "-c", "core.fsmonitor=false", "--git-dir=" ~ repository, "worktree", "prune"],
            Start(env: env, wholeEnv: true));
        if (run.status == 0) return null;
        const said = run.output.strip;
        return said.length ? said[0 .. said.length > 300 ? 300 : $] : "exit " ~ run.status.stringof;
    }
    catch (Exception e) return e.msg;
}

/// What removing a home did to the worktrees it held.
struct HomeRemoval
{
    string[] detached, untrusted;
    string[] pruneFailed; /// "repository: error", for each prune still to be retried
}

final class HomeCleanup
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// Told of a home just before it goes, so that whoever keeps worktrees in it can let go of them. Set by the host.
    void delegate(string home) releasing;

    /// The repositories the company has approved: every ticket's work directories, which managers set and workers do not, and any the caller adds.
    string[] trustedRepositories(const string[] extra = null)
    {
        string[] dirs;
        foreach (row; db.all("SELECT workdirs FROM tickets WHERE workdirs<>'[]'"))
        {
            try
                foreach (d; parseJsonString(row["workdirs"].get!string))
                    if (d.type == Json.Type.string) dirs ~= d.get!string;
            catch (Exception) {}
        }
        string[] known;
        foreach (d; dirs ~ extra)
            if (isAbsolute(d) && exists(d) && !known.canFind(d)) known ~= d;
        return known;
    }

    /**
     * Prune the repositories still waiting: all of them, or only those named. One leaves the list once its prune
     * succeeds or the repository itself has gone; otherwise it stays, with its error, for the next try.
     * Returns what failed.
     */
    string[] retryPrunes(const string[] only = null)
    {
        string[] failed;
        foreach (row; db.all("SELECT repo FROM worktree_prunes ORDER BY created_at"))
        {
            const repo = row["repo"].get!string;
            if (only !is null && !only.any!(r => samePath(r, repo))) continue;
            const error = exists(repo) ? prune(repo) : null;
            if (error is null) db.run("DELETE FROM worktree_prunes WHERE repo=?", repo);
            else
            {
                db.run("UPDATE worktree_prunes SET attempts=attempts+1, error=? WHERE repo=?", error, repo);
                failed ~= repo ~ ": " ~ error;
            }
        }
        return failed;
    }

    /**
     * Remove a home inside `root`: survey its worktrees, put the approved repositories on record to prune, remove
     * the tree without following any link, then prune. A home that is itself a link loses only the link.
     */
    HomeRemoval remove(string home, string root, const string[] trusted)
    {
        import std.datetime : Clock, UTC;

        if (isLink(home))
        {
            removeTreeWithin(home, root);
            return HomeRemoval.init;
        }
        if (releasing !is null) releasing(home);
        const plan = planWorktrees(home, root, trusted);
        const at = timestamp(Clock.currTime(UTC()));
        foreach (repo; plan.repositories) db.run("INSERT OR IGNORE INTO worktree_prunes (repo,home,created_at) VALUES (?,?,?)", repo, home, at);
        removeTreeWithin(home, root);
        return HomeRemoval(plan.detached.dup, plan.untrusted.dup, plan.repositories.length ? retryPrunes(plan.repositories) : null);
    }

    // ── the sweep ──

    /// The company's homes folders: where homes are made, and beside the company's database.
    string[] roots()
    {
        auto context = db.context;
        if (context is null) return null;
        const beside = buildPath(dirName(context.dbPath), "homes");
        return samePath(context.homesDir, beside) ? [context.homesDir] : [context.homesDir, beside];
    }

    // The session a home is named for, "S-<id>-<handle>"; zero for any other name.
    private static long named(string home)
    {
        import std.algorithm : countUntil;
        import std.conv : ConvException, to;

        const name = baseName(home);
        if (!name.startsWith("S-")) return 0;
        const end = name[2 .. $].countUntil('-');
        if (end < 1) return 0;
        try return name[2 .. 2 + end].to!long;
        catch (ConvException) return 0;
    }

    // Every session that has the path as its home or is named by it, which is its home before its first turn puts it on record. Newest first.
    private Session[] users(string home)
    {
        const id = named(home);
        Session[] all;
        foreach (s; db.list!Session("SELECT * FROM sessions WHERE id=? OR home_dir IS NOT NULL ORDER BY id DESC", id))
            if (s.id.value == id || (s.home_dir.get("").length && samePath(s.home_dir.get, home))) all ~= s;
        return all;
    }

    private static bool live(const Session s) => s.status == SessionStatus.queued || s.status == SessionStatus.running || s.status == SessionStatus.idle;

    /// Why a home must stay; null when nothing needs it.
    string blocker(string home)
    {
        import std.conv : to;

        if (!roots.any!(r => samePath(dirName(home), r))) return "not directly inside a homes folder";
        const all = users(home);
        foreach (s; all)
            if (live(s)) return "S-" ~ s.id.to!string ~ " is " ~ cast(string) s.status;
        foreach (s; all)
            if (s.import_pending) return "S-" ~ s.id.to!string ~ " is being imported";
        foreach (row; db.all("SELECT id, workdirs FROM tickets WHERE status NOT IN ('done','cancelled') AND workdirs<>'[]'"))
        {
            try
                foreach (d; parseJsonString(row["workdirs"].get!string))
                    if (d.type == Json.Type.string && isAbsolute(d.get!string) && within(d.get!string, home)) return "open ticket T-" ~ row["id"].to!string ~ " works in it";
            catch (Exception) {}
        }
        return null;
    }

    /// What became of one home.
    struct Teardown
    {
        bool removed;
        HomeRemoval removal;
        string kept; /// why it stays
        bool live; /// a session still uses it, which is the ordinary state after a handover and not worth a report
    }

    /**
     * Erase one ended home, unless something still needs it. `trusted` adds approved repositories; `afterRemove`
     * runs only once the home has gone. Throws when the removal is refused or fails; the sweep tries again later.
     */
    Teardown tearDown(string home, const string[] trusted = null, scope void delegate(string home) afterRemove = null)
    {
        const why = blocker(home);
        if (why.length) return Teardown(false, HomeRemoval.init, why, users(home).any!(s => live(s)));
        if (!present(home)) return Teardown.init;
        const all = users(home);
        auto removal = remove(home, dirName(home), trustedRepositories(trusted));
        if (afterRemove !is null) afterRemove(home);
        const at = timestamp(Clock.currTime(UTC()));
        foreach (s; all)
            if (s.home_dir.get("").length && samePath(s.home_dir.get, home)) db.run("UPDATE sessions SET home_removed_at=? WHERE id=? AND home_removed_at IS NULL", at, s.id);
        return Teardown(true, removal);
    }

    /// What one sweep did.
    struct Swept
    {
        string[] removed;
        string[2][] kept; /// home, and why
        string[2][] failed; /// home, and the error
        string[] pruneFailed; /// repositories whose prune is still waiting
        bool more; /// time ran out with homes still to look at
    }

    /**
     * Remove every ended home in the homes folders: those of sessions that finished or failed, those whose session
     * is gone, and those a removal left behind when it failed. Prunes still waiting are retried first. Only
     * "S-<id>-…" entries directly in a homes folder are looked at, and each is checked against the database just
     * before it goes. A home lately ended waits out the grace, and a retired worker's last session waits for a revival.
     */
    Swept sweep(SysTime at = Clock.currTime(UTC()), Duration grace = HOME_GRACE, Duration budget = Duration.max, const string[] trusted = null,
        scope void delegate(string home) afterRemove = null)
    {
        import std.algorithm : max;
        import std.datetime.stopwatch : AutoStart, StopWatch;
        import std.file : timeLastModified;

        Swept result = {pruneFailed: retryPrunes()};
        auto watch = StopWatch(AutoStart.yes);
        foreach (root; roots)
        {
            string[] homes;
            try
                foreach (entry; dirEntries(root, SpanMode.shallow, false))
                    if (named(entry.name)) homes ~= entry.name;
            catch (FileException) continue;
            foreach (home; homes)
            {
                const all = users(home);
                if (all.any!(s => live(s))) continue;
                auto ended = SysTime.min;
                foreach (s; all)
                {
                    const stamp = parseTime(s.ended_at.get(s.updated_at));
                    if (!stamp.isNull) ended = max(ended, stamp.get);
                }
                if (!all.length)
                {
                    try ended = timeLastModified(home);
                    catch (FileException) {}
                }
                if (ended != SysTime.min && at - ended < grace) continue;
                if (all.any!(s => company.workers.held(s, at))) continue;
                if (watch.peek > budget)
                {
                    result.more = true;
                    return result;
                }
                try
                {
                    auto done = tearDown(home, trusted, afterRemove);
                    result.pruneFailed ~= done.removal.pruneFailed;
                    if (done.removed) result.removed ~= home;
                    else if (done.kept.length) result.kept ~= [home, done.kept];
                }
                catch (Exception e) result.failed ~= [home, e.msg];
            }
        }
        return result;
    }
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : mkdirRecurse, tempDir, write;
    import std.process : execute;

    import headcount.company : testCompany;

    const root = buildPath(tempDir, "headcount-homecleanup-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root))
    {
        clearReadOnly(root);
        rmdirRecurse(root);
    }
    const homes = buildPath(root, "homes"), outside = buildPath(root, "outside");
    mkdirRecurse(buildPath(outside, "kept"));
    write(buildPath(outside, "kept", "precious.txt"), "keep me");

    assert(isInside(buildPath(homes, "a"), homes) && !isInside(homes, homes) && !isInside(homes ~ "x", homes) && !isInside(outside, homes));

    // A tree goes whole; one outside its root, or absent, does not.
    const home = buildPath(homes, "S-1-ada");
    mkdirRecurse(buildPath(home, "work", "deep"));
    write(buildPath(home, "work", "deep", "note.txt"), "x");
    assert(collectExceptionMsg(removeTreeWithin(outside, homes)).length && exists(buildPath(outside, "kept", "precious.txt")));
    assert(!removeTreeWithin(buildPath(homes, "S-9-gone"), homes));

    // A link out of the tree is removed as a link: what it points at stays.
    bool linked;
    version (Windows) linked = execute(["cmd", "/c", "mklink", "/J", buildPath(home, "work", "packages"), buildPath(outside, "kept")]).status == 0;
    else
    {
        import std.file : symlink;

        symlink(buildPath(outside, "kept"), buildPath(home, "work", "packages"));
        linked = true;
    }
    assert(linked && exists(buildPath(home, "work", "packages", "precious.txt")));
    assert(removeTreeWithin(home, homes) && !exists(home) && exists(buildPath(outside, "kept", "precious.txt")));

    // A home holding a worktree of an approved repository has that repository pruned once the home has gone.
    if (execute(["git", "--version"]).status != 0) return;
    const repo = buildPath(root, "repo");
    mkdirRecurse(repo);
    string git(string[] args...) => execute(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"] ~ args).output;
    git("init", "-q");
    write(buildPath(repo, "a.txt"), "a");
    git("add", "a.txt");
    git("commit", "-q", "-m", "first");
    const second = buildPath(homes, "S-2-ada");
    mkdirRecurse(second);
    git("worktree", "add", "-q", "-b", "topic", buildPath(second, "tree"));
    assert(exists(buildPath(second, "tree", "a.txt")) && git("worktree", "list").canFind("topic"));

    auto company = testCompany();
    scope (exit) company.close();
    auto cleanup = new HomeCleanup(company);
    auto untrusted = planWorktrees(second, homes, null);
    assert(untrusted.untrusted.length == 1 && !untrusted.repositories.length);
    auto plan = planWorktrees(second, homes, [repo]);
    assert(plan.repositories.length == 1 && plan.detached.length == 1 && !plan.untrusted.length);
    auto removal = cleanup.remove(second, homes, [repo]);
    assert(removal.detached.length == 1 && !removal.pruneFailed.length && !exists(second), removal.pruneFailed.length ? removal.pruneFailed[0] : "");
    assert(!git("worktree", "list").canFind("topic") && company.db.get("SELECT COUNT(*) n FROM worktree_prunes")["n"] == 0);
    assert(collectExceptionMsg(planWorktrees(buildPath(homes, "S-3-none"), homes, null)).length);
}

unittest
{
    import core.time : hours;
    import std.conv : to;
    import std.file : mkdirRecurse, tempDir;

    import headcount.company : testCompany;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire;
    import headcount.db : now;

    const root = buildPath(tempDir, "headcount-homesweep-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    auto company = testCompany();
    scope (exit) company.close();
    company.db.context = new CompanyContext(root, "main");
    const homes = company.db.context.homesDir;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    const long_ago = timestamp(Clock.currTime(UTC()) - 2.hours);
    string home(string status, string ended)
    {
        const id = company.db.insert("INSERT INTO sessions (staff_id,status,created_at,updated_at,ended_at) VALUES (?,?,?,?,?)", ada, status, ended, ended, status == "idle" ? null : ended);
        const dir = buildPath(homes, "S-" ~ id.to!string ~ "-ada");
        company.db.run("UPDATE sessions SET home_dir=? WHERE id=?", dir, id);
        mkdirRecurse(dir);
        return dir;
    }

    // An ended home goes once its grace has passed; one in use, one just ended and anything not named for a session stay.
    const ended = home("done", long_ago), fresh = home("failed", now()), used = home("idle", long_ago);
    const other = buildPath(homes, "notes");
    mkdirRecurse(other);
    assert(company.homeCleanup.blocker(used).canFind(" is idle") && company.homeCleanup.blocker(root) == "not directly inside a homes folder");
    auto swept = company.homeCleanup.sweep();
    assert(swept.removed == [ended] && !swept.failed.length && !exists(ended) && exists(fresh) && exists(used) && exists(other));
    assert(company.db.get("SELECT home_removed_at FROM sessions WHERE home_dir=?", ended)["home_removed_at"].type == Json.Type.string);
    // A home whose session is gone from the database is found on disk all the same.
    const orphan = buildPath(homes, "S-999-gone");
    mkdirRecurse(orphan);
    assert(company.homeCleanup.sweep(Clock.currTime(UTC()) + 1.hours).removed.length == 2 && !exists(orphan) && !exists(fresh) && exists(used));
}

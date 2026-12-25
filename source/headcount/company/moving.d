/**
 * Moving companies to another machine.
 *
 * A server's home is copied there with everything in it, and what it holds then still names the folders of the machine
 * it came from. Here the companies are made to live where they are now. What a company knows of itself by folder is
 * changed: its own home, its sessions' homes, its worktrees and mirrors, and the folders granted to people, roles, projects and
 * open tickets. A granted folder outside the company did not come along, and is taken off its list and said. What
 * people wrote is left as they wrote it.
 *
 * Sessions carry on: a backend is given its history from the record when it does not find its own.
 */
module headcount.company.moving;

import std.algorithm : canFind, map;
import std.array : array, replace, split;
import std.conv : to;
import std.file : exists;
import std.path : buildNormalizedPath, buildPath;
import std.string : indexOf, lastIndexOf, startsWith, stripRight, toLower;

import vibe.data.json : Json, parseJsonString;

import headcount.agent.projectnotes : namesOf;
import headcount.company.context : CompanyContext, companyRootKey, realPath;
import headcount.company.host : hostIn;
import headcount.company.registry : parseRegistry, Registered;
import headcount.company.types : fail;
import headcount.db : DB, found;
import headcount.host.git : insidePlace, samePlace;

/// What became of one company.
struct Moved
{
    string id, from, to; /// `from` is empty when it lived here already
    long sessions, worktrees; /// how many now have their folder here
    string[] dropped; /// granted folders that are not here, with whose they were
}

private bool ofWindows(string path) => path.length > 2 && path[1] == ':' && (path[2] == '\\' || path[2] == '/');

/// Where something in the folder `from` lies now that the folder is `to`. Null when it was not in there. Either may be of any system.
string rebased(string path, string from, string to)
{
    const windows = from.ofWindows;
    string plain(string p) => windows ? p.replace("\\", "/") : p;
    const root = plain(from).stripRight("/"), full = plain(path);
    if (full.length < root.length) return null;
    const head = full[0 .. root.length];
    if (windows ? head.toLower != root.toLower : head != root) return null;
    const rest = full[root.length .. $];
    if (rest.length && rest[0] != '/' || rest.split("/").canFind("..")) return null;
    return buildPath([to] ~ rest.split("/"));
}

unittest
{
    import std.path : dirSeparator;

    string here(string p) => p.replace("/", dirSeparator);
    assert(rebased(`D:\Companies\acme\homes\S-1`, `D:\Companies\acme`, here("/srv/acme")) == here("/srv/acme/homes/S-1"));
    assert(rebased(`d:/companies/Acme/`, `D:\Companies\acme\`, here("/srv/acme")) == here("/srv/acme"));
    assert(rebased(`D:\Companies\acme2\x`, `D:\Companies\acme`, "/srv/acme") is null && rebased(`D:\Companies\acme\..\x`, `D:\Companies\acme`, "/srv/acme") is null && rebased(`C:\x`, `D:\Companies\acme`, "/srv/acme") is null);
    assert(rebased("/home/a/x", "/home/a", here("/srv/a")) == here("/srv/a/x") && rebased("/home/A/x", "/home/a", "/srv/a") is null);
}

/// Give a file a second name.
version (unittest) private void alsoAt(string path, string other)
{
    version (Windows)
    {
        import core.sys.windows.windows : CreateHardLinkW;
        import std.utf : toUTF16z;

        assert(CreateHardLinkW(other.toUTF16z, path.toUTF16z, null));
    }
    else
    {
        import core.sys.posix.unistd : link;
        import std.string : toStringz;

        assert(link(path.toStringz, other.toStringz) == 0);
    }
}

/// Called with what is about to be changed, to have a test end there.
version (unittest) package void delegate(string what) cutShort;

// Whether something is in a folder itself: neither it nor any folder on the way is a link that may lead elsewhere. The folder is given by its real name.
private bool isIn(string folder, string path) => path.exists && insidePlace(folder, path) && samePlace(realPath(path), path);

// Whether a link is there, though it may lead nowhere, which does not count as existing.
private bool isLink(string path)
{
    import std.file : FileException, isSymlink;

    try return path.isSymlink;
    catch (FileException) return false;
}

// Refuse a link in place of what has to be there itself.
private void refuseLink(string path)
{
    if (path.isLink) fail(path ~ " is a link. Copy what it leads to in its place.");
}

package void discard(string path)
{
    import std.file : remove;

    if (path.isLink || path.exists) remove(path);
}

/// Where `exchange` makes what is to take a file's place.
package string freshOf(string path) => path ~ ".settling";

// Put something new in the place of a file, all at once. What was there stays until then.
package void exchange(string path, scope void delegate(string fresh) make)
{
    import std.file : rename;

    const fresh = freshOf(path);
    discard(fresh);
    make(fresh);
    version (unittest) if (cutShort !is null) cutShort(path);
    rename(fresh, path);
}

/// Make a company that was copied into the folder `home` live there. Nothing changes when it does already.
Moved settleIn(string home, string id)
{
    auto context = new CompanyContext(home, id);
    auto db = new DB(context);
    scope (exit) db.close();
    auto record = db.get("SELECT id,home FROM company WHERE singleton=1");
    if (!record.found) fail("Company " ~ id ~ " has no company record.");
    if (record["id"].get!string != id) fail("The folder " ~ home ~ " holds the company " ~ record["id"].get!string ~ ", not " ~ id ~ ".");
    const from = record["home"].get!string;
    Moved moved = {id: id, to: context.home};
    if (companyRootKey(from) == companyRootKey(context.home)) return moved;
    moved.from = from;
    // All that is not in the database comes first: the record says when a company is settled, and until then this is done again.
    settleGit(from, context.home);
    // These speak of a server on the other machine, whose process number may be anybody's here.
    foreach (left; [context.hostAlivePath, context.hostRestartPath]) discard(left);
    version (unittest) if (cutShort !is null) cutShort("the record");

    string[] settled(const string[] folders, string whose)
    {
        string[] kept;
        foreach (folder; folders)
        {
            auto here = rebased(folder, from, context.home);
            if (here is null) here = folder;
            if (!here.exists) moved.dropped ~= folder ~ " (" ~ whose ~ ")";
            else if (!kept.canFind(here)) kept ~= here;
        }
        return kept;
    }

    void lists(string table, string column, string whose, string which = "1")
    {
        foreach (row; db.all("SELECT id, " ~ column ~ " AS list, " ~ whose ~ " AS whose FROM " ~ table ~ " WHERE " ~ column ~ " NOT IN ('','[]') AND " ~ which))
        {
            const before = parseJsonString(row["list"].get!string).get!(Json[]).map!(j => j.get!string).array, after = settled(before, row["whose"].get!string);
            if (after != before) db.run("UPDATE " ~ table ~ " SET " ~ column ~ "=? WHERE id=?", Json(after.map!(p => Json(p)).array).toString, row["id"].get!long);
        }
    }

    db.tx({
        foreach (row; db.all("SELECT id,home_dir FROM sessions WHERE home_dir IS NOT NULL"))
            if (const here = rebased(row["home_dir"].get!string, from, context.home))
            {
                db.run("UPDATE sessions SET home_dir=? WHERE id=?", here, row["id"].get!long);
                moved.sessions++;
            }
        // A session taken in from outside ran in a person's own folder. Without that it runs in its home.
        foreach (row; db.all("SELECT id,launch_cwd FROM sessions WHERE launch_cwd IS NOT NULL"))
        {
            const there = row["launch_cwd"].get!string, here = rebased(there, from, context.home);
            if (here !is null) db.run("UPDATE sessions SET launch_cwd=? WHERE id=?", here, row["id"].get!long);
            else if (!there.exists) db.run("UPDATE sessions SET launch_cwd=NULL WHERE id=?", row["id"].get!long);
        }
        foreach (row; db.all("SELECT id,home,path FROM managed_worktrees WHERE removed_at IS NULL"))
        {
            const root = rebased(row["home"].get!string, from, context.home), path = rebased(row["path"].get!string, from, context.home);
            if (root is null || path is null) continue;
            db.run("UPDATE managed_worktrees SET home=?, path=? WHERE id=?", root, path, row["id"].get!long);
            moved.worktrees++;
        }
        lists("staff", "additional_workdirs", "'@' || handle");
        lists("sessions", "additional_workdirs", "'S-' || id", "status NOT IN ('done','failed')");
        lists("projects", "additional_workdirs", "'P:' || slug");
        lists("tickets", "workdirs", "'T-' || id", "status NOT IN ('done','cancelled')");
        foreach (row; db.all("SELECT w.id, w.path, p.slug FROM position_workdirs w JOIN positions p ON p.id=w.position_id"))
        {
            const here = settled([row["path"].get!string], "role " ~ row["slug"].get!string);
            if (!here.length) db.run("DELETE FROM position_workdirs WHERE id=?", row["id"].get!long);
            else if (here[0] != row["path"].get!string) db.run("UPDATE position_workdirs SET path=? WHERE id=?", here[0], row["id"].get!long);
        }
        // The names of what is in the vault are written as on the machine that kept them.
        if (from.ofWindows) db.run(`UPDATE vault SET rel_path=replace(rel_path,'\','/')`);
        db.run("UPDATE company SET home=? WHERE singleton=1", context.home);
    });
    return moved;
}

/**
 * Make the mirrors and worktrees below a company's home, which name each other by folder, find each other again. Those
 * that Windows wrote are also made to look unchanged to git on Linux, where only what somebody changed should. Agents
 * wrote there, so nothing is followed out of the home. Throws, once all is tried, when git could not work with some of it.
 */
private void settleGit(string from, string home)
{
    import std.array : join;
    import std.file : dirEntries, isFile, read, SpanMode, write;
    import std.path : baseName, dirName;
    import std.string : strip;

    string[] broken;

    // Rewrite a file that holds one folder, if that was in the old home.
    void points(string file, string before = null)
    {
        if (!isIn(home, file) || !file.isFile) return;
        const said = cast(string) read(file);
        if (!said.startsWith(before)) return;
        // Not written over: git on Windows hides some of these, and a hidden file cannot be.
        if (const here = rebased(said[before.length .. $].strip, from, home)) exchange(file, (fresh) { write(fresh, before ~ here ~ "\n"); });
    }

    void walk(string dir)
    {
        const repository = buildPath(dir, "HEAD").exists && buildPath(dir, "objects").exists;
        if (repository) points(buildPath(dir, "objects", "info", "alternates"));
        foreach (entry; dirEntries(dir, SpanMode.shallow, false))
        {
            if (entry.isSymlink || !entry.isDir || entry.name.baseName == "objects") continue;
            const back = buildPath(entry.name, "gitdir");
            if (dir.baseName == "worktrees" && isIn(home, back))
            {
                points(back);
                const link = (cast(string) read(back)).strip;
                points(link, "gitdir: ");
                version (Posix) if (from.ofWindows) broken ~= likeHere(dirName(link), home);
            }
            // The server's own copies are made anew where they do not suit it.
            if (entry.name.baseName != ".serve") walk(entry.name);
        }
        version (Posix) if (repository && from.ofWindows) broken ~= forHere(dir, home);
    }

    const mirrors = buildPath(home, "mirrors");
    refuseLink(mirrors);
    if (mirrors.exists) walk(mirrors);
    if (broken.length) fail("Git cannot work with some of what was copied:\n  " ~ broken.join("\n  ") ~ "\nRepair or remove each, and settle again.");
}

version (Posix)
{
    import headcount.host.git : Git, GitCall, GitResult;

    private string[] complaint(string path, const GitResult got)
    {
        import std.string : strip;

        return [path ~ ": " ~ (got.errors.strip.length ? got.errors.strip : "git ended with " ~ got.status.to!string)];
    }

    // Take away what git on Windows noted of its filesystem, and have line ends that it wrote count as no change. Returns what went wrong.
    private string[] forHere(string repository, string home)
    {
        import std.string : strip;

        // In the file itself: git goes nowhere near a submodule whose checkout is gone.
        const file = buildPath(repository, "config");
        if (file.isLink) return [file ~ ": it is a link"];
        if (!file.exists) return null;
        auto git = new Git;
        enum NOT_THERE = 5, NOT_SET = 1;
        foreach (key; ["core.filemode", "core.symlinks", "core.ignorecase"])
        {
            const got = git.run(["config", "--file=" ~ file, "--unset-all", key]);
            if (got.status && got.status != NOT_THERE) return complaint(file, got);
        }
        const set = git.run(["config", "--file=" ~ file, "core.autocrlf", "input"]);
        if (set.status) return complaint(file, set);
        // A submodule's says where it is checked out.
        const tree = git.run(["config", "--file=" ~ file, "core.worktree"]);
        if (tree.status == NOT_SET) return null;
        return tree.status ? complaint(file, tree) : likeHere(buildNormalizedPath(buildPath(repository, tree.output.strip)), home);
    }

    // Windows keeps no right to run a file, and git there writes a link as a file with its target in it. Returns what went wrong.
    private string[] likeHere(string folder, string home)
    {
        import std.conv : octal;
        import std.file : copy, getAttributes, getSize, isFile, read, setAttributes, symlink;

        // One that did not come along, or was never in the home, is left out.
        if (!isIn(home, folder) || !buildPath(folder, ".git").exists) return null;
        const listed = (new Git).run(["ls-files", "--stage", "-z"], GitCall(cwd: folder));
        if (listed.status) return complaint(folder, listed);
        foreach (line; listed.output.split("\0"))
        {
            const tab = line.indexOf('\t');
            if (tab < 0) continue;
            const path = buildPath(folder, line[tab + 1 .. $]);
            const runs = line.startsWith("100755 ");
            if (!runs && !line.startsWith("120000 ") || !isIn(home, path) || !path.isFile) continue;
            if (runs)
            {
                const wanted = getAttributes(path) | octal!111;
                if (wanted == getAttributes(path)) continue;
                // In a copy when the file has another name, which may be outside.
                if (path.namesOf == 1) setAttributes(path, wanted);
                else exchange(path, (fresh) { copy(path, fresh); setAttributes(fresh, wanted); });
            }
            else if (path.getSize < 4096)
            {
                const target = cast(string) read(path);
                exchange(path, (fresh) { symlink(target, fresh); });
            }
        }
        return null;
    }
}

unittest
{
    import std.file : getAttributes, mkdirRecurse, readText, remove, rename, tempDir, write;
    import std.path : dirName;
    import std.process : thisProcessID;
    import std.string : strip;
    import headcount.company.homecleanup : removeTreeWithin;
    import headcount.host.git : Git, GitCall;

    const root = buildPath(realPath(tempDir), "headcount-moving-git-test-" ~ thisProcessID.to!string);
    scope (exit) removeTreeWithin(root, dirName(root));
    const old = buildPath(root, "old", "acme"), home = buildPath(root, "new", "acme"), source = buildPath(root, "source");
    enum OLD = `D:\Companies\acme`;
    foreach (folder; [source, buildPath(old, "homes", "S-1-ada"), dirName(home)]) mkdirRecurse(folder);
    auto git = new Git;
    string at(string folder, const string[] args...) => git.must(args.dup, GitCall(cwd: folder, protocols: ["file"])).strip;
    at(source, "init", "--quiet");
    write(buildPath(source, "run.sh"), "#!/bin/sh\n");
    write(buildPath(source, "text"), "one\ntwo\n");
    write(buildPath(source, "link"), "text");
    at(source, "add", ".");
    at(source, "update-index", "--chmod=+x", "run.sh");
    at(source, "update-index", "--cacheinfo", "120000," ~ at(source, "hash-object", "link") ~ ",link");
    at(source, "-c", "user.name=a", "-c", "user.email=a@b.test", "commit", "--quiet", "-m", "x");
    // A mirror that takes its objects from another, and a worktree of it.
    const serve = buildPath("mirrors", ".serve", "acme", "app.git"), mirror = buildPath("mirrors", "acme", "app.git"), tree = buildPath("homes", "S-1-ada", "app");
    at(root, "clone", "--quiet", "--bare", source, buildPath(old, serve));
    at(root, "clone", "--quiet", "--bare", "--shared", buildPath(old, serve), buildPath(old, mirror));
    at(buildPath(old, mirror), "config", "core.symlinks", "false");
    at(buildPath(old, mirror), "worktree", "add", "--quiet", "-b", "topic", buildPath(old, tree));
    write(buildPath(old, tree, "new"), "of ada");
    // A submodule whose checkout is gone.
    const gone = buildPath(mirror, "worktrees", "app", "modules", "gone");
    at(root, "init", "--quiet", "--bare", buildPath(old, gone));
    foreach (setting; [["core.bare", "false"], ["core.worktree", "../../../../gone"], ["core.ignorecase", "true"]]) at(root, "config", "--file=" ~ buildPath(old, gone, "config"), setting[0], setting[1]);
    version (Posix)
    {
        import std.conv : octal;
        import std.file : setAttributes;

        at(buildPath(old, mirror), "config", "core.filemode", "false");
        setAttributes(buildPath(old, tree, "run.sh"), octal!644);
        remove(buildPath(old, tree, "text"));
        at(buildPath(old, tree), "-c", "core.autocrlf=true", "checkout", "--", "text");
        assert(readText(buildPath(old, tree, "text")) == "one\r\ntwo\r\n");
    }
    // As it would be had all that been on Windows.
    const metadata = buildPath(mirror, "worktrees", "app");
    write(buildPath(old, mirror, "objects", "info", "alternates"), OLD ~ `\mirrors\.serve\acme\app.git\objects` ~ "\n");
    write(buildPath(old, metadata, "gitdir"), "D:/Companies/acme/homes/S-1-ada/app/.git\n");
    version (Windows) remove(buildPath(old, tree, ".git"));
    write(buildPath(old, tree, ".git"), "gitdir: D:/Companies/acme/mirrors/acme/app.git/worktrees/app\n");
    version (Windows)
    {
        import std.file : setAttributes;

        setAttributes(buildPath(old, tree, ".git"), 2); // hidden, as git leaves it
    }
    rename(old, home);
    const outside = buildPath(root, "outside"), pointer = "gitdir: " ~ OLD ~ `\mirrors\x` ~ "\n";
    version (Posix)
    {
        import std.exception : collectExceptionMsg;
        import std.file : symlink;

        // What cannot be read is said, and is put right once it can be.
        const index = buildPath(home, metadata, "index");
        rename(index, index ~ ".kept");
        write(index, "no index");
        const said = collectExceptionMsg(settleGit(OLD, home));
        assert(said.canFind(buildPath(home, tree) ~ ": ") && said.canFind("settle again"), said);
        rename(index ~ ".kept", index);
        // Cut short with the link about to take its place, the file is still there.
        cutShort = (what) { if (what == buildPath(home, tree, "link")) throw new Exception("cut short"); };
        scope (exit) cutShort = null;
        assert(collectExceptionMsg(settleGit(OLD, home)) == "cut short" && readText(buildPath(home, tree, "link")) == "text");
        cutShort = null;
        // Links that lead out of the home are left alone, and so is what they lead to, and what is one file with another outside.
        mkdirRecurse(buildPath(outside, "worktrees", "w"));
        alsoAt(buildPath(home, tree, "run.sh"), buildPath(outside, "run.sh"));
        write(buildPath(outside, "pointer"), pointer);
        write(buildPath(outside, "worktrees", "w", "gitdir"), OLD ~ `\homes\w\.git`);
        symlink(outside, buildPath(home, "mirrors", "linked"));
        symlink(outside, buildPath(home, "homes", "S-2-ada"));
        foreach (name, back; ["parent": buildPath(home, "homes", "S-2-ada", "pointer"), "itself": buildPath(home, "homes", "S-1-ada", "pointer"), "staged": buildPath(home, "homes", "S-1-ada", "real")])
        {
            mkdirRecurse(buildPath(home, mirror, "worktrees", name));
            write(buildPath(home, mirror, "worktrees", name, "gitdir"), back);
        }
        symlink(buildPath(outside, "pointer"), buildPath(home, "homes", "S-1-ada", "pointer"));
        write(buildPath(home, "homes", "S-1-ada", "real"), pointer);
        symlink(buildPath(outside, "made"), buildPath(home, "homes", "S-1-ada", "real.settling"));
    }
    foreach (time; 0 .. 2)
    {
        settleGit(OLD, home);
        assert(readText(buildPath(home, tree, ".git")).strip == "gitdir: " ~ buildPath(home, metadata));
        assert(at(buildPath(home, tree), "status", "--porcelain") == "?? new", at(buildPath(home, tree), "status", "--porcelain"));
        assert(at(buildPath(home, tree), "log", "--format=%s") == "x");
    }
    version (Posix)
    {
        import std.exception : collectExceptionMsg;
        import std.file : isSymlink, symlink;

        foreach (repository; [mirror, gone])
            assert(at(root, "config", "--file=" ~ buildPath(home, repository, "config"), "core.autocrlf") == "input" && !readText(buildPath(home, repository, "config")).canFind("ignorecase"));
        assert(buildPath(home, tree, "link").isSymlink && (getAttributes(buildPath(home, tree, "run.sh")) & octal!111) == octal!111);
        assert((getAttributes(buildPath(outside, "run.sh")) & octal!777) == octal!644 && readText(buildPath(outside, "run.sh")) == "#!/bin/sh\n");
        assert(readText(buildPath(outside, "pointer")) == pointer && !buildPath(outside, "made").exists);
        assert(readText(buildPath(outside, "worktrees", "w", "gitdir")) == OLD ~ `\homes\w\.git`);
        assert(readText(buildPath(home, "homes", "S-1-ada", "real")).strip == "gitdir: " ~ buildPath(home, "mirrors", "x"));
        rename(buildPath(home, "mirrors"), buildPath(outside, "mirrors"));
        symlink(buildPath(outside, "mirrors"), buildPath(home, "mirrors"));
        assert(collectExceptionMsg(settleGit(OLD, home)).canFind(" is a link."));
    }
}

/**
 * Make the companies a copied server's home lists live in it, each in the folder below it that is called what it was
 * called there. The list is written last, so that this can be run again when it was cut short.
 */
Moved[] settleAll(string serveHome)
{
    import std.file : readText, write;
    import std.string : strip;

    serveHome = realPath(serveHome);
    const list = buildPath(serveHome, "companies.json");
    refuseLink(list);
    if (!list.exists) fail("There is no companies.json in " ~ serveHome ~ ". Copy the whole home of the other server, that file included.");
    const registry = parseRegistry(readText(list));
    string[] homes;
    foreach (c; registry.companies)
    {
        const plain = c.home.ofWindows ? c.home.replace("\\", "/").stripRight("/") : c.home.stripRight("/");
        const here = buildPath(serveHome, plain[plain.lastIndexOf('/') + 1 .. $]);
        if (here.exists && !isIn(serveHome, here)) fail("The folder of company " ~ c.id ~ ", " ~ here ~ ", leads elsewhere. Copy the company itself to it.");
        foreach (part; ["", "-wal", "-shm", "-journal"])
        {
            const file = buildPath(here, "harness.db" ~ part);
            refuseLink(file);
            if (file.exists && file.namesOf != 1) fail(file ~ " has another name elsewhere, where the change would show. Put a copy in its place.");
        }
        if (!buildPath(here, "harness.db").exists) fail("Company " ~ c.id ~ " is not here: there is no company database in " ~ here ~ ".");
        homes ~= realPath(here);
    }
    // A company that lives here already may be in use. One that does not cannot be: no server runs it.
    foreach (i, c; registry.companies)
        if (companyRootKey(c.home) == companyRootKey(homes[i]))
            if (const pid = hostIn(new CompanyContext(homes[i], c.id)))
            {
                fail("The server is running (process " ~ pid.to!string ~ "). Stop it first.");
            }
    Moved[] moved;
    Json[] entries;
    foreach (i, c; registry.companies)
    {
        moved ~= settleIn(homes[i], c.id);
        entries ~= Json(["id": Json(c.id), "home": Json(homes[i]), "operator": Json(c.operator)]);
    }
    const text = Json(["version": Json(2), "revision": Json(registry.revision), "companies": Json(entries)]).toPrettyString;
    if (text.strip != readText(list).strip)
        exchange(list, (fresh) { write(fresh, text ~ "\n"); });
    return moved;
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : mkdirRecurse, remove, rmdirRecurse, tempDir, write;
    import std.process : thisProcessID;

    import headcount.company : Company;
    import headcount.company.founding : establish, Founding;
    import headcount.company.registry : openAll, readRegistry;
    import headcount.company.types : VaultId;
    import headcount.db : now;

    const root = buildPath(realPath(tempDir), "headcount-moving-test-" ~ thisProcessID.to!string);
    scope (exit) if (root.exists) rmdirRecurse(root);
    const home = buildPath(root, "acme"), granted = buildPath(root, "shared");
    foreach (folder; [buildPath(home, "homes", "S-1-ada", "x"), buildPath(home, "shared"), granted]) mkdirRecurse(folder);
    enum OLD = `D:\Companies\acme`;
    long session, imported, ticket;
    VaultId kept;
    {
        auto company = new Company(new DB(new CompanyContext(home)));
        scope (exit) company.close();
        const ada = company.establish(Founding("Acme", "ada", "Ada"));
        auto db = company.db;
        session = db.insert("INSERT INTO sessions (staff_id,status,home_dir,additional_workdirs,created_at,updated_at) VALUES (?,'idle',?,?,?,?)", ada, OLD ~ `\homes\S-1-ada`,
            `["D:\\Companies\\acme\\shared"]`, now(), now());
        imported = db.insert("INSERT INTO sessions (staff_id,status,home_dir,launch_cwd,created_at,updated_at) VALUES (?,'idle',?,?,?,?)", ada, OLD ~ `\homes\S-2-ada`, `C:\Code\thing`, now(), now());
        db.run("UPDATE staff SET additional_workdirs=? WHERE id=?", Json([Json(`D:\Code\tool`), Json(granted)]).toString, ada);
        ticket = db.insert("INSERT INTO tickets (title,status,workdirs,created_by,created_at,updated_at) VALUES ('t','open',?,?,?,?)", `["d:/companies/acme/homes/S-1-ada/x","D:\\Companies\\acme\\left","E:\\gone"]`, ada, now(), now());
        kept = VaultId(db.insert("INSERT INTO vault (title,description,rel_path,staff_id,created_at) VALUES ('a','',?,?,?)", `1\a b.txt`, ada, now()));
        db.run("UPDATE company SET home=?", OLD);
    }
    mkdirRecurse(buildPath(home, "vault", "1"));
    write(buildPath(home, "vault", "1", "a b.txt"), "kept");
    // The copied marker of the other machine's server is no server here, though a process here has its number.
    write(buildPath(home, "host.alive"), `{"pid":` ~ thisProcessID.to!string ~ `}`);
    assert(collectExceptionMsg(settleAll(root)).startsWith("There is no companies.json in "));
    const list = buildPath(root, "companies.json");
    write(list, `{"version":2,"revision":"r7","companies":[{"id":"acme","home":"D:\\Companies\\acme","operator":"ada"},{"id":"bolt","home":"D:\\Companies\\bolt","operator":"ada"}]}`);
    assert(collectExceptionMsg(settleAll(root)).startsWith("Company bolt is not here"));
    write(list, `{"version":2,"revision":"r7","companies":[{"id":"acme","home":"D:\\Companies\\acme\\","operator":"ada"}]}`);

    version (Posix)
    {
        import std.file : rename, symlink;

        // Nothing is opened or written through a link.
        const outside = buildPath(root, "outside"), away = buildPath(outside, "away");
        mkdirRecurse(outside);
        foreach (path; [home, buildPath(home, "harness.db"), list])
        {
            rename(path, away);
            symlink(away, path);
            const said = collectExceptionMsg(settleAll(root));
            assert(said.canFind(path == home ? "leads elsewhere" : " is a link."), said);
            remove(path);
            rename(away, path);
        }
    }
    // Nor in a file that is also somewhere else.
    {
        import std.file : read;

        const file = buildPath(home, "harness.db"), other = buildPath(root, "other.db"), before = read(file);
        alsoAt(file, other);
        assert(collectExceptionMsg(settleAll(root)).canFind(" has another name elsewhere") && read(other) == before);
        remove(other);
    }
    // Cut short before the record, all of it is done the next time.
    {
        cutShort = (what) { if (what == "the record") throw new Exception("cut short"); };
        scope (exit) cutShort = null;
        assert(collectExceptionMsg(settleAll(root)) == "cut short" && !buildPath(home, "host.alive").exists);
    }
    auto moved = settleAll(root);
    assert(moved.length == 1 && moved[0].from == OLD && moved[0].to == home && moved[0].sessions == 2, moved.to!string);
    assert(moved[0].dropped == [`D:\Code\tool (@ada)`, `D:\Companies\acme\left (T-` ~ ticket.to!string ~ ")", `E:\gone (T-` ~ ticket.to!string ~ ")"], moved.to!string);
    assert(!buildPath(home, "host.alive").exists);
    {
        auto opened = openAll(readRegistry(list));
        scope (exit) foreach (o; opened) o.company.close();
        auto company = opened[0].company;
        string text(string sql, long id) => company.db.get(sql, id)["x"].to!string;
        assert(opened[0].name == "Acme" && readRegistry(list).revision == "r7");
        assert(company.db.get("SELECT home_dir x FROM sessions WHERE id=?", session)["x"].get!string == buildPath(home, "homes", "S-1-ada"));
        assert(company.db.get("SELECT additional_workdirs x FROM sessions WHERE id=?", session)["x"].get!string == Json([Json(buildPath(home, "shared"))]).toString);
        assert(company.db.get("SELECT launch_cwd x FROM sessions WHERE id=?", imported)["x"].type == Json.Type.null_);
        assert(company.db.get("SELECT additional_workdirs x FROM staff")["x"].get!string == Json([Json(granted)]).toString);
        assert(company.db.get("SELECT workdirs x FROM tickets")["x"].get!string == Json([Json(buildPath(home, "homes", "S-1-ada", "x"))]).toString);
        assert(company.vault.path(kept).exists);
    }
    // Once is enough, and a second time changes nothing.
    moved = settleAll(root);
    assert(moved.length == 1 && !moved[0].from.length && !moved[0].sessions);
}

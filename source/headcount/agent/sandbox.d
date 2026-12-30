/**
 * Keeping an agent's processes to the folders they were given.
 *
 * On Linux a client is started in a namespace of its own, made by bubblewrap, that holds only what is put in
 * it: the system's programs, read-only; the session's home and the folders granted to it; and what the client
 * needs of its sign-in. Everything the client starts is in there with it. A path that was not given is not
 * refused, it is not there: another session's home, a company's database, the server's own files.
 *
 * The user's home is a folder of the session's own, so that caches and settings the agent leaves there are
 * its own as well. Each backend says what else its client has to see.
 *
 * What this does not do: the network is the machine's, and a client can read the sign-in it runs on. Folders
 * are bound when a client starts, so one granted meanwhile is seen from the next turn on.
 */
module headcount.agent.sandbox;

import std.algorithm : any, canFind, endsWith, startsWith;
import std.path : absolutePath, baseName, buildNormalizedPath, buildPath, dirName, pathSplitter;

/// Where a session's own things are kept, in its home. The agent does not see it there: what is mounted from it must not be exchanged for a link.
enum OWN_FOLDER = ".headcount";

/// What the host lets a session's processes see besides the system.
struct Sight
{
    bool confined; /// whether they are confined at all; without it the rest means nothing
    string[] writable; /// folders they may change, by their real names, the session's home among them
    string[] readable; /// files and folders they may only read
    string[] hidden; /// the server's own files and folders, which they do not see even where what is around them is shown
    void delegate(ref Sandbox) needs; /// shows what the backend's client has to see besides
}

/// A client's surroundings, put together before it is started.
struct Sandbox
{
    private static struct Mount
    {
        string inner;
        string[] args;
    }

    private Mount[] mounts;
    private string own, userHome;

    /// Everything a session's client sees whichever client it is. `home` is the session's, `userHome` that of the user the server runs as.
    this(const Sight sight, string home, string userHome, const string[string] env)
    {
        import std.algorithm : splitter;
        import std.file : exists, isDir, isSymlink, thisExePath;

        own = buildPath(home, OWN_FOLDER);
        this.userHome = userHome;
        foreach (dir; ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/opt"])
        {
            if (!dir.exists) continue;
            if (dir.isSymlink) add(dir, ["--symlink", readLink(dir), dir]);
            else shows(dir);
        }
        // Names are looked up through a file that is often kept elsewhere, and replaced there: its folder is shown.
        const resolver = "/etc/resolv.conf".exists ? real_("/etc/resolv.conf") : null;
        if (resolver.length && !resolver.startsWith("/etc/")) shows(resolver.dirName);
        // What programs ask to learn how many processors they have, and how much of them.
        foreach (dir; ["/sys/devices/system/cpu", "/sys/fs/cgroup"]) shows(dir);
        add("/dev", ["--dev", "/dev"]);
        add("/proc", ownProc ? ["--proc", "/proc"] : ["--ro-bind", "/proc", "/proc"]);
        // On the disk, not in memory: builds put much there.
        owns("/tmp", "tmp");
        owns("/var/tmp", "tmp"); // no link, or nothing granted below it could be put there
        owns(userHome, "user");
        foreach (file; [".gitconfig", ".config/git"]) shows(buildPath(userHome, file));
        // What the user installed for themselves, by the folders their programs are found in.
        if (auto path = "PATH" in env)
            foreach (dir; (*path).splitter(':'))
                if (dir.length && within(userHome, dir) && dir.exists && dir.isDir)
                {
                    const above = dir.dirName;
                    shows(dir.baseName == "bin" && above != userHome && above != buildPath(userHome, ".local") ? above : dir);
                }
        shows(thisExePath);
        foreach (path; sight.readable) shows(path);
        foreach (path; sight.hidden) hides(path);
        foreach (path; sight.writable) opens(path);
        add(own, ["--tmpfs", own]);
    }

    /// Show a file or folder where it is, not to be changed. One that is not there is left out.
    void shows(string path)
    {
        add(path, ["--ro-bind-try", path, path]);
    }

    /// Let a file or folder be changed where it is.
    void opens(string path)
    {
        add(path, ["--bind-try", path, path]);
    }

    /// Put a folder in another's place, to be changed there.
    void opensAs(string folder, string inner)
    {
        add(inner, ["--bind", folder, inner]);
    }

    /// Put a folder of the session's own in the place of one that others use too.
    void owns(string inner, string name)
    {
        opensAs(kept(name), inner);
    }

    // A folder among the session's own things, made when it is not there. What stands in its place, such as a link the agent left before it was confined, goes.
    private string kept(string name)
    {
        import std.file : exists, FileException, isDir, isSymlink, mkdir, mkdirRecurse, remove;

        static void folder(string path)
        {
            bool other;
            try other = path.isSymlink || !path.isDir;
            catch (FileException) {} // nothing is there
            if (other) remove(path);
            if (!path.exists) mkdir(path);
        }

        mkdirRecurse(own.dirName);
        folder(own);
        string at = own;
        foreach (part; name.pathSplitter)
        {
            at = buildPath(at, part);
            folder(at);
        }
        return at;
    }

    /// Leave a folder empty but for what is put inside it, and a file with nothing to read.
    void hides(string path)
    {
        import std.file : exists, isDir;

        if (!path.exists) return;
        if (path.isDir) add(path, ["--tmpfs", path]);
        else empties(path);
    }

    /// Leave nothing to read in a file.
    void empties(string path)
    {
        import std.file : exists, write;

        // Not /dev/null, which is a device and cannot be opened where it is mounted.
        const nothing = buildPath(kept("nothing"), "file");
        if (!nothing.exists) write(nothing, "");
        add(path, ["--ro-bind", nothing, path]);
    }

    /// Show what a program needs that was not installed with the system: the folder it is really in, or the packages it is one of.
    void showsProgram(string program)
    {
        import std.string : indexOf;

        const file = real_(program);
        if (!file.length || ["/usr", "/opt"].any!(dir => within(dir, file))) return;
        enum PACKAGES = "/node_modules/";
        const packages = file.indexOf(PACKAGES);
        const folder = packages >= 0 ? file[0 .. packages + PACKAGES.length - 1] : file.dirName;
        shows(folder == userHome || folder.dirName == folder ? file : folder);
        if (within(userHome, program.absolutePath)) shows(program.dirName == userHome ? program : program.dirName);
    }

    // Of two for one place the later counts.
    private void add(string inner, string[] args)
    {
        foreach (ref m; mounts)
            if (m.inner == inner)
            {
                m.args = args;
                return;
            }
        mounts ~= Mount(inner, args);
    }

    /// The command that runs another in here.
    string[] command(const string[] inside, string cwd)
    {
        import std.algorithm : sort, SwapStrategy;
        import std.array : array;
        import std.range : walkLength;

        // Its own processes only, which end with it; none of the server's to signal or look into.
        string[] all = ["bwrap", "--unshare-pid", "--unshare-ipc", "--die-with-parent", "--new-session"];
        // A folder comes before what is put inside it.
        auto ordered = mounts.dup;
        ordered.sort!((a, b) => a.inner.pathSplitter.walkLength < b.inner.pathSplitter.walkLength, SwapStrategy.stable);
        foreach (m; ordered) all ~= m.args;
        return all ~ ["--chdir", cwd, "--"] ~ inside;
    }
}

/**
 * The command that runs a client for a turn: as it is, or in a sandbox when the host confines the session.
 * `also` adds what this turn's client has to see besides. Throws when the session is to be confined and cannot be.
 */
string[] confined(const Sight sight, string home, string cwd, const string[string] env, string[] command, scope void delegate(ref Sandbox) also = null)
{
    if (!sight.confined) return command;
    if (auto why = sandboxTrouble()) throw new Exception(why);
    auto box = Sandbox(sight, home, env["HOME"], env);
    box.showsProgram(command[0].canFind('/') ? command[0] : found(command[0], env.get("PATH", null)));
    if (sight.needs !is null) sight.needs(box);
    if (also !is null) also(box);
    return box.command(command, cwd.length ? cwd : home);
}

// Where a program is on a search path; its name when nowhere.
private string found(string program, string path)
{
    import std.algorithm : splitter;
    import std.file : exists;

    foreach (dir; path.splitter(':'))
        if (dir.length && buildPath(dir, program).exists) return buildPath(dir, program);
    return program;
}

version (Posix) private import std.file : readLink;
else private string readLink(string path) => path;

/// Whether a path is a folder's own or lies under it, both as they are written.
private bool within(string folder, string path)
{
    const root = folder.buildNormalizedPath, target = path.buildNormalizedPath;
    return target == root || (target.length > root.length && target.startsWith(root) && (root.endsWith("/") || target[root.length] == '/'));
}

// A path with every link in it followed; null when it leads nowhere.
private string real_(string path)
{
    version (Posix)
    {
        import core.stdc.stdlib : free;
        import core.sys.posix.stdlib : realpath;
        import std.string : fromStringz, toStringz;

        auto found = realpath(path.toStringz, null);
        scope (exit) free(found);
        return found.fromStringz.idup;
    }
    else return path;
}

/// The folder this server is installed in; null when it lies among other programs, as in /usr/local/bin.
string installFolder()
{
    import std.algorithm : splitter;
    import std.file : thisExePath;
    import std.process : environment;

    const folder = thisExePath.dirName;
    const root = folder.dirName.baseName == "versions" ? folder.dirName.dirName : folder;
    return within("/usr", root) || environment.get("PATH", "").splitter(':').canFind(root) ? null : root;
}

/**
 * Why no agent can be confined here, or null when one can. Asked before an agent is started: one that should be
 * confined and cannot be must not run.
 */
string sandboxTrouble()
{
    version (linux)
    {
        import std.string : strip;
        import headcount.process : run;

        __gshared bool works;
        if (works) return null;
        string said;
        try
        {
            const tried = run(["bwrap", "--unshare-pid", "--unshare-ipc", "--ro-bind", "/", "/", "true"]);
            if (!tried.status)
            {
                works = true;
                return null;
            }
            said = tried.output.strip;
        }
        catch (Exception) return "Agents here are kept to their own folders with bubblewrap, which is not installed. Install the package \"bubblewrap\", or set agent_isolation = off to let them see all this server's user can.";
        return "Agents here are kept to their own folders with bubblewrap, which does not work on this machine: " ~ said ~ ". Set agent_isolation = off to let them see all this server's user can.";
    }
    else return "Agents can be kept to their own folders only on Linux.";
}

// Whether a namespace may have a /proc of its own. A container often forbids it: then the machine's is shown, in which the other processes can be seen but not looked into.
private bool ownProc()
{
    version (linux)
    {
        import headcount.process : run;

        __gshared int known;
        if (!known)
        {
            try known = run(["bwrap", "--unshare-pid", "--ro-bind", "/", "/", "--proc", "/proc", "true"]).status ? -1 : 1;
            catch (Exception) return true;
        }
        return known > 0;
    }
    else return true;
}

version (linux) unittest
{
    import std.file : exists, mkdirRecurse, readText, rmdirRecurse, symlink, write;
    import std.string : strip;

    import headcount.process : run;

    if (auto why = sandboxTrouble())
    {
        import std.stdio : writeln;

        writeln("Not tested: ", why);
        return;
    }
    // Below a folder that is the session's own in there: what was given is still found in it.
    const root = buildPath("/var/tmp", "headcount-sandbox-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) rmdirRecurse(root);
    const home = buildPath(root, "homes", "S-1-ada"), other = buildPath(root, "homes", "S-2-bob"), granted = buildPath(root, "granted"),
        shown = buildPath(root, "shown"), user = buildPath(root, "user"), secret = buildPath(root, "auth.db");
    foreach (dir; [home, other, granted, shown, buildPath(user, ".local", "bin"), buildPath(user, ".ssh"), buildPath(shown, "own")]) mkdirRecurse(dir);
    foreach (file; [buildPath(other, "x"), buildPath(granted, "x"), buildPath(shown, "x"), secret, buildPath(user, ".ssh", "id"), buildPath(user, ".gitconfig"), buildPath(shown, "own", "x"), buildPath(shown, "conf")]) write(file, "here\n");

    auto box = Sandbox(Sight(true, [home, granted, buildPath(root, "gone")], [shown], [buildPath(shown, "own"), buildPath(shown, "conf")]), home, user, ["PATH": buildPath(user, ".local", "bin") ~ ":/usr/bin:/bin"]);
    string does(string script) => run(box.command(["sh", "-c", script], home)).output.strip;
    void says(string script, string wanted)
    {
        const said = does(script);
        assert(said == wanted, script ~ " said: " ~ said);
    }

    says("pwd; echo hi > made; echo hi > " ~ granted ~ "/made; cat " ~ granted ~ "/x", home ~ "\nhere");
    assert(readText(buildPath(home, "made")) == "hi\n" && readText(buildPath(granted, "made")) == "hi\n");
    // It reads what it is shown, and can change neither that nor the system.
    says("cat " ~ shown ~ "/x; touch " ~ shown ~ "/made 2>/dev/null || echo refused; touch /usr/made 2>/dev/null || echo refused", "here\nrefused\nrefused");
    // The rest is not there: another's home, the server's files, the user's own keys.
    says("for f in " ~ other ~ " " ~ secret ~ " " ~ user ~ "/.ssh /root; do test -e $f && echo $f; done; ls " ~ buildPath(root, "homes"), "S-1-ada");
    // What is the server's stays hidden in a folder that is shown.
    says("ls " ~ shown ~ "/own; cat " ~ shown ~ "/conf " ~ shown ~ "/x", "here");
    // What it leaves in the user's home and among temporary files is its own, and there the next time.
    says("cat " ~ user ~ "/.gitconfig; echo a > " ~ user ~ "/left; echo b > /tmp/left", "here");
    assert(!exists(buildPath(user, "left")));
    says("cat " ~ user ~ "/left /var/tmp/left", "a\nb");
    // It does not see where those are kept, and a link left there from before leads nowhere.
    says("ls -A " ~ buildPath(home, OWN_FOLDER) ~ "; mv " ~ buildPath(home, OWN_FOLDER) ~ " away 2>/dev/null || echo stays", "stays");
    rmdirRecurse(buildPath(home, OWN_FOLDER, "tmp"));
    symlink(other, buildPath(home, OWN_FOLDER, "tmp"));
    box = Sandbox(Sight(true, [home]), home, user, ["PATH": "/usr/bin:/bin"]);
    says("cat /tmp/x 2>/dev/null; echo c > /tmp/left; cat /tmp/left", "c");
    assert(!exists(buildPath(other, "left")));
    // It cannot reach a process outside.
    import std.conv : to;
    import std.process : thisProcessID;
    says("kill -0 " ~ thisProcessID.to!string ~ " 2>/dev/null && test $$ != " ~ thisProcessID.to!string ~ " && echo reached; cat /proc/" ~ thisProcessID.to!string ~ "/environ 2>/dev/null | wc -c", "0");
}

version (Posix) unittest
{
    assert(within("/a", "/a") && within("/a", "/a/b") && !within("/a", "/ab") && within("/", "/a"));
}

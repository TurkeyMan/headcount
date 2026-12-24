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
import std.stdio : File;

/// Where a session's own things are kept, in its home. The agent does not see it there: what is mounted from it must not be exchanged for a link.
enum OWN_FOLDER = ".headcount";

/// What agents on one sign-in share of its profile: a folder in it that holds only what the clients need to renew the sign-in for each other.
enum SHARED_FOLDER = "headcount";

/// Whether agents' processes are confined to their folders: on Linux, unless the operator turned it off.
bool agentsConfined()
{
    import std.process : environment;

    const asked = environment.get("HEADCOUNT_AGENT_ISOLATION", "");
    if (asked.length && asked != "on" && asked != "off") throw new Exception("agent_isolation must be on or off.");
    version (linux) return asked != "off";
    else return false;
}

/**
 * The profile a confined session's client has for itself, by its real name: its transcripts, its settings and whatever
 * else it keeps. The agent can change all of it, so the host neither reads nor writes there through a link.
 */
string ownProfile(string home, string client)
{
    const known = real_(home);
    return buildPath(known.length ? known : home, OWN_FOLDER, client);
}

/// Open a file that a client wrote in its profile, to read it. Where the profile is a session's own, throws `NotBeneath` for a link, and for what is no ordinary file.
File openKept(string file)
{
    import headcount.realfile : openReal;

    return file.pathSplitter.canFind(OWN_FOLDER) ? openReal(file) : File(file, "rb");
}

/// A folder among a session's own things, made when it is not there. What stands in its place, such as a link the agent left before it was confined, goes.
string ownFolder(string home, string name)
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

    mkdirRecurse(home);
    string at = buildPath(home, OWN_FOLDER);
    folder(at);
    foreach (part; name.pathSplitter)
    {
        at = buildPath(at, part);
        folder(at);
    }
    return at;
}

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

    private static struct Owned
    {
        string inner, folder;
    }

    private Mount[] mounts;
    private Owned[] owned;
    private string home, userHome;

    /// Everything a session's client sees whichever client it is. `home` is the session's, `userHome` that of the user the server runs as.
    this(const Sight sight, string home, string userHome, const string[string] env)
    {
        import std.algorithm : splitter;
        import std.file : exists, isDir, thisExePath;

        this.home = home;
        this.userHome = userHome;
        system();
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
        const own = buildPath(home, OWN_FOLDER);
        add(own, ["--tmpfs", own]);
    }

    /**
     * For a program of the server's own that works where agents can write, and could be made to run or open something by
     * what they left there: the system's programs, the folders it works in, those it reads, and nothing else.
     */
    static Sandbox apart(const string[] writable, const string[] readable, string userHome)
    {
        import std.file : exists, isDir, isSymlink;

        Sandbox box;
        box.userHome = userHome;
        box.system();
        foreach (dir; ["/tmp", "/var/tmp"]) box.add(dir, ["--tmpfs", dir]);
        foreach (path; readable) box.shows(path);
        foreach (path; writable)
        {
            box.opens(path);
            const kept = buildPath(path, OWN_FOLDER);
            if (kept.exists && !kept.isSymlink && kept.isDir) box.add(kept, ["--tmpfs", kept]);
        }
        return box;
    }

    // The system: its programs, its settings and its devices.
    private void system()
    {
        import std.file : exists, isSymlink;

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
        add("/proc", processes());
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

    /// Put a folder in another's place, or a file, to be changed there.
    void opensAs(string folder, string inner)
    {
        add(inner, ["--bind", folder, inner]);
    }

    /// Put a folder of the session's own in the place of one that others use too, and answer where it is kept.
    string owns(string inner, string name)
    {
        const folder = ownFolder(home, name);
        owned ~= Owned(inner, folder);
        opensAs(folder, inner);
        return folder;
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
        const nothing = buildPath(ownFolder(home, "nothing"), "file");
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

    // What goes into a folder of the session's own goes onto names the agent may have changed since: a link among them could lead out of there.
    private void unlinked(string inner) const
    {
        import std.file : FileException, isSymlink, remove;
        import std.path : relativePath;

        size_t nearest = owned.length;
        foreach (i, o; owned)
            if (o.inner != inner && within(o.inner, inner) && (nearest == owned.length || within(owned[nearest].inner, o.inner))) nearest = i;
        if (nearest == owned.length) return;
        string at = owned[nearest].folder;
        foreach (part; relativePath(inner, owned[nearest].inner).pathSplitter)
        {
            at = buildPath(at, part);
            try
                if (at.isSymlink) remove(at);
            catch (FileException) return; // nothing is there
        }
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
        foreach (m; ordered)
        {
            unlinked(m.inner);
            all ~= m.args;
        }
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

/**
 * The command that runs a program of the server's own in `cwd` with no more than it needs, as `Sandbox.apart` says.
 * `also` adds what this one has to see besides. Throws when that cannot be done here.
 */
string[] apart(const string[] command, const string[] writable, const string[] readable, string cwd, const string[string] env, scope void delegate(ref Sandbox) also = null)
{
    if (auto why = sandboxTrouble()) throw new Exception(why);
    auto box = Sandbox.apart(writable, readable, env.get("HOME", "/root"));
    box.showsProgram(command[0].canFind('/') ? command[0] : found(command[0], env.get("PATH", null)));
    if (also !is null) also(box);
    return box.command(command, cwd);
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

/// What `sandboxTrouble` is to say, for a test of what is done then.
version (unittest) __gshared string pretendedTrouble;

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

        version (unittest)
            if (pretendedTrouble.length) return pretendedTrouble;
        __gshared bool works;
        if (works) return null;
        string said;
        try
        {
            const tried = run(["bwrap", "--unshare-pid", "--unshare-ipc", "--ro-bind", "/", "/", "true"]);
            if (!tried.status)
            {
                works = processes().length > 0;
                return works ? null : "Agents here would see what every other program was started with, so none is started. This machine is a container that does not let them have a process list of their own. Let its own list show each program only what it may look into: as root, run \"mount -o remount,hidepid=invisible /proc\", at each start of the machine. Or set agent_isolation = off to let agents see all this server's user can.";
            }
            said = tried.output.strip;
        }
        catch (Exception) return "Agents here are kept to their own folders with bubblewrap, which is not installed. Install the package \"bubblewrap\", or set agent_isolation = off to let them see all this server's user can.";
        return "Agents here are kept to their own folders with bubblewrap, which does not work on this machine: " ~ said ~ ". Set agent_isolation = off to let them see all this server's user can.";
    }
    else return "Agents can be kept to their own folders only on Linux.";
}

/**
 * How a sandbox is given a list of processes that holds its own and no others: what another was started with can be
 * read there. A container often forbids a namespace a /proc of its own. The machine's does as well where it shows
 * a process only to who may look into it, for none outside may be looked into from in here. Null when neither is so.
 */
private string[] processes()
{
    enum OWN = ["--proc", "/proc"], HIDING = ["--ro-bind", "/proc", "/proc"];
    version (linux)
    {
        import std.conv : to;
        import std.process : thisProcessID;
        import std.string : strip;
        import headcount.process : run;

        __gshared int known;
        if (!known)
            foreach (i, way; [OWN, HIDING])
            {
                const tried = run(["bwrap", "--unshare-pid", "--ro-bind", "/", "/"] ~ way ~ ["sh", "-c", i ? "test -e /proc/self/stat && ! test -e /proc/" ~ thisProcessID.to!string ~ " && echo alone" : "echo alone"]);
                if (tried.status || tried.output.strip != "alone") continue;
                known = cast(int) i + 1;
                break;
            }
        return known == 1 ? OWN : known == 2 ? HIDING : null;
    }
    else return OWN;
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
    // A program of the server's own sees still less: the folders it was given for the call, and not even what is the session's own in there.
    const call = apart(["sh", "-c", "echo c > made; cat " ~ shown ~ "/x; touch " ~ shown ~ "/made 2>/dev/null || echo refused; for f in " ~ granted ~ " " ~ other ~ " " ~ secret ~ " " ~ user ~ "/.gitconfig /tmp/left; do test -e $f && echo $f; done; ls -A " ~ OWN_FOLDER],
        [home], [shown], home, ["HOME": user, "PATH": "/usr/bin:/bin"]);
    assert(run(call).output.strip == "here\nrefused" && readText(buildPath(home, "made")) == "c\n", run(call).output);
    // It cannot reach a process outside.
    import std.conv : to;
    import std.process : thisProcessID;
    says("kill -0 " ~ thisProcessID.to!string ~ " 2>/dev/null && test $$ != " ~ thisProcessID.to!string ~ " && echo reached; cat /proc/" ~ thisProcessID.to!string ~ "/environ 2>/dev/null | wc -c", "0");
}

version (Posix) unittest
{
    assert(within("/a", "/a") && within("/a", "/a/b") && !within("/a", "/ab") && within("/", "/a"));
}

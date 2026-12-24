/**
 * Git, as the host runs it on repositories that workers can also write.
 *
 * A worker can put anything in a repository's config, and a credential must never go where that could send
 * it. So every call ignores the machine's and the user's settings, runs no hook and no helper, follows no
 * redirect, asks nobody for a password and may use only the protocols it is told. A credential is given for
 * one call, in that call's environment, and is taken out of whatever the call says afterwards.
 *
 * Where agents are confined, a call on a repository they can write is confined too, to the folders it needs:
 * what they put there must not run or read anything that they could not themselves.
 */
module headcount.host.git;

import core.atomic : atomicLoad, atomicStore;
import core.thread : Thread;
import core.time : Duration, minutes, MonoTime, msecs;
import std.algorithm : canFind, endsWith, filter, startsWith;
import std.array : array, join, replace;
import std.path : absolutePath, buildNormalizedPath, buildPath, dirName;
import std.string : strip;

import headcount.agent.profile : canonical;
import headcount.company.types : fail;

/// How long a call that talks to a forge may take, and one that does not.
enum FETCH_TIMEOUT = 15.minutes, LOCAL_TIMEOUT = 2.minutes;

version (Windows) private enum NULL_DEVICE = "NUL";
else private enum NULL_DEVICE = "/dev/null";

/// Whether two paths name the same place, as this machine's filesystem compares names.
bool samePlace(string a, string b)
{
    import std.uni : toLower;

    auto x = buildNormalizedPath(absolutePath(a)), y = buildNormalizedPath(absolutePath(b));
    version (Windows) return x.replace("/", "\\").toLower == y.replace("/", "\\").toLower;
    else return x == y;
}

/// Whether a path lies under a directory, by name.
bool insidePlace(string root, string path)
{
    import std.path : isAbsolute, relativePath;

    const rel = relativePath(buildNormalizedPath(absolutePath(path)), buildNormalizedPath(absolutePath(root)));
    return rel.length && rel != "." && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * A directory reached through no link: its real name is the name given. Returns that name. With
 * `mayBeMissing`, the directory itself need not be there yet, though everything above it must be.
 */
string plainDirectory(string path, bool mayBeMissing = false)
{
    import std.file : exists, isDir;

    const wanted = buildNormalizedPath(absolutePath(path));
    if (!wanted.exists)
    {
        if (!mayBeMissing) fail("Directory is inaccessible: " ~ wanted);
        return buildPath(plainDirectory(dirName(wanted)), wanted[dirName(wanted).length .. $].strip("\\/"));
    }
    if (!wanted.isDir) fail("Use a directory without symlinks or junctions: " ~ wanted);
    const actual = canonical(wanted);
    if (!actual.length) fail("Directory is inaccessible: " ~ wanted);
    if (!samePlace(actual, wanted)) fail("Use a directory without symlinks or junctions: " ~ wanted);
    return actual;
}

/// Refuse a checkout whose Git metadata is not a worktree of the repository at `common`, each pointing at the other.
void checkGitLink(string common, string destination)
{
    import std.file : exists, getSize, isFile, readText;
    import std.regex : ctRegex, matchFirst;

    const dotGit = buildPath(destination, ".git");
    if (!dotGit.exists || !dotGit.isFile || getSize(dotGit) > 4096) fail("The existing directory has unrelated Git metadata.");
    auto m = readText(dotGit).matchFirst(ctRegex!`^gitdir: ([^\r\n]+)\r?\n?$`);
    if (m.empty) fail("The existing directory has unrelated Git metadata.");
    const metadata = plainDirectory(buildNormalizedPath(absolutePath(m[1], destination)));
    if (!samePlace(dirName(metadata), buildPath(common, "worktrees"))) fail("The existing worktree points to a different backing repository.");
    const backlink = buildNormalizedPath(absolutePath(readText(buildPath(metadata, "gitdir")).strip, metadata));
    if (!samePlace(backlink, dotGit)) fail("The existing worktree metadata points elsewhere.");
}

/// Take away every link under a directory, never following one: what a link points at is somebody else's.
void unlinkLinksWithin(string root)
{
    import std.file : dirEntries, isSymlink, remove, rmdir, SpanMode;

    string[] links;
    void walk(string dir)
    {
        string[] names;
        try
            foreach (e; dirEntries(dir, SpanMode.shallow, false)) names ~= e.name;
        catch (Exception) return;
        foreach (path; names)
        {
            bool link, folder;
            try
            {
                import std.file : isDir;

                link = isLink(path);
                folder = !link && path.isDir;
            }
            catch (Exception) continue;
            if (link) links ~= path;
            else if (folder) walk(path);
        }
    }

    walk(root);
    foreach (path; links)
    {
        try remove(path);
        catch (Exception)
        {
            try rmdir(path);
            catch (Exception) {}
        }
    }
}

// A symbolic link, or on Windows a junction or any other reparse point.
private bool isLink(string path)
{
    version (Windows)
    {
        import std.file : getAttributes;

        return (getAttributes(path) & 0x400) != 0;
    }
    else
    {
        import std.file : isSymlink;

        return isSymlink(path);
    }
}

/// What one call answered.
struct GitResult
{
    int status;
    string output, errors;
}

/// How one call is made.
struct GitCall
{
    string cwd;
    string token; /// a forge credential for this call alone; empty for none
    const(string)[] protocols; /// what it may fetch or push over; none unless it has a token, then the runner's own
    const(string)[] writes, reads; /// where given, the only folders the call can change and read
    string into; /// a file for what it prints, which is then not in its answer
    bool push; /// whether a refusal is of a push, for what is said about it
    Duration timeout = LOCAL_TIMEOUT;
}

final class Git
{
    /// The protocols a call with a credential may use.
    string[] protocols = ["https"];

    private shared bool stopped;
    private shared int running; // the process ID of the call in progress, or zero

    /// Stop the call in progress and refuse any more.
    void stop()
    {
        atomicStore(stopped, true);
        const pid = atomicLoad(running);
        if (pid) killTree(pid);
    }

    bool isStopped() const => atomicLoad(stopped);

    /// The process of the call in progress, or zero.
    int inProgress() const => atomicLoad(running);

    // A call and all it started, such as the program that writes a pack.
    private static void killTree(int pid) nothrow
    {
        version (Windows)
        {
            import std.conv : to;
            import headcount.process : run;

            try run(["taskkill", "/pid", pid.to!string, "/t", "/f"]);
            catch (Exception) {}
        }
        else
        {
            import core.sys.posix.signal : kill, SIGKILL;

            kill(-pid, SIGKILL);
        }
    }

    /// The environment of a call: this process's, without what could steer Git, and with what keeps it from being steered.
    string[string] environment(const string[] allowed, string token = null) const
    {
        import std.base64 : Base64;
        import std.process : environment;
        import std.uni : toUpper;

        string[string] env;
        foreach (name, value; environment.toAA)
        {
            const upper = name.toUpper;
            if (!upper.startsWith("GIT_") && !upper.startsWith("HARNESS_") && !upper.startsWith("HEADCOUNT_") && upper != "SSH_ASKPASS") env[name] = value;
        }
        env["GIT_CONFIG_NOSYSTEM"] = "1";
        env["GIT_CONFIG_GLOBAL"] = NULL_DEVICE;
        env["GIT_TERMINAL_PROMPT"] = "0";
        env["GIT_NO_LAZY_FETCH"] = "1";
        env["GIT_ALLOW_PROTOCOL"] = allowed.length ? allowed.join(":") : "none";
        env["GIT_ASKPASS"] = "";
        if (token.length)
        {
            env["GIT_CONFIG_COUNT"] = "1";
            env["GIT_CONFIG_KEY_0"] = "http.extraHeader";
            env["GIT_CONFIG_VALUE_0"] = "Authorization: Basic " ~ Base64.encode(cast(const(ubyte)[])("x-access-token:" ~ token)).idup;
        }
        return env;
    }

    // What a confined call is told of that: where programs are, the language, and what steers Git. The rest may hold secrets of this server's.
    private static string[string] plain(const string[string] env)
    {
        string[string] kept;
        foreach (name, value; env)
            if (["HOME", "LANG", "LANGUAGE", "PATH", "TZ"].canFind(name) || name.startsWith("GIT_") || name.startsWith("LC_")) kept[name] = value;
        return kept;
    }

    private static void discard(const string[] paths) nothrow
    {
        import std.file : exists, remove;

        // A process that was stopped lets go of its files a moment after it is gone.
        foreach (path; paths)
            foreach (attempt; 0 .. 25)
            {
                try
                {
                    if (path.exists) remove(path);
                    break;
                }
                catch (Exception) {}
                try Thread.sleep(20.msecs);
                catch (Exception) {}
            }
    }

    /// Make one call and answer with how it ended, whatever that was.
    GitResult run(const string[] args, GitCall call = GitCall.init)
    {
        import std.file : readText, tempDir;
        import headcount.agent.sandbox : apart;
        import headcount.process : Proc, Start;
        import std.stdio : File;
        import std.uuid : randomUUID;

        if (isStopped) throw new Exception("stopped");
        const fixed = ["git", "-c", "core.hooksPath=" ~ NULL_DEVICE, "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", "-c", "credential.helper=",
            "-c", "http.followRedirects=false", "-c", "core.longpaths=true",
            // No call tidies the repository on the way. Git would do it again at every call where what has piled up is too new to remove.
            "-c", "gc.auto=0", "-c", "maintenance.auto=false"];
        const allowed = call.protocols.length ? call.protocols : call.token.length ? protocols : null;
        auto env = environment(allowed, call.token);
        const(string)[] command = fixed ~ args;
        if (call.writes.length || call.reads.length)
        {
            assert(!call.token.length, "a credential never goes where agents can write");
            env = plain(env);
            command = apart(command, call.writes, call.reads ~ buildPath(env.get("HOME", "/root"), ".config", "git"), call.cwd.length ? call.cwd : (call.writes ~ call.reads)[0], env);
        }
        // What it says goes to files of its own: nothing is left waiting on a pipe nobody reads.
        const stem = buildPath(tempDir, "headcount-git-" ~ randomUUID().toString);
        scope (exit) discard([stem ~ ".out", stem ~ ".err"]);
        int status;
        {
            auto output = File(call.into.length ? call.into : stem ~ ".out", "wb"), errors = File(stem ~ ".err", "wb");
            auto input = File(NULL_DEVICE, "rb");
            auto pid = Proc.start(command, input, output, errors, Start(env: env, wholeEnv: true, cwd: call.cwd, leads: true));
            atomicStore(running, pid.id);
            scope (exit) atomicStore(running, 0);
            const until = MonoTime.currTime + call.timeout;
            for (;;)
            {
                if (pid.tryWait(status))
                {
                    // Ended by the stop itself, it did not fail.
                    if (status != 0 && isStopped) throw new Exception("stopped");
                    break;
                }
                if (isStopped || MonoTime.currTime > until)
                {
                    killTree(pid.id);
                    pid.wait();
                    throw new Exception(isStopped ? "stopped" : "Git took too long and was stopped.");
                }
                Thread.sleep(15.msecs);
            }
        }
        return GitResult(status, call.into.length ? null : readText(stem ~ ".out"), readText(stem ~ ".err"));
    }

    /// Make a call that must succeed, and answer with what it printed. A failure is refused in words a worker can act on.
    string must(const string[] args, GitCall call = GitCall.init)
    {
        import std.conv : to;
        import std.regex : ctRegex, matchFirst;

        const got = run(args, call);
        if (got.status == 0) return got.output;
        auto detail = got.errors.strip;
        if (detail.length > 600) detail = detail[0 .. 600];
        if (call.token.length) detail = detail.replace(call.token, "[token]");
        if (call.push && !detail.matchFirst(ctRegex!(`non-fast-forward|fetch first|stale info`, "i")).empty)
            detail ~= " GitHub has commits this push would drop. Run worktree_fetch, rebase onto origin/<branch>, and push again; use force_with_lease only to replace your own earlier push.";
        else if (call.token.length && !detail.matchFirst(ctRegex!(`\b(?:403|404|401)\b|Authentication failed|not found|could not read Username|denied`, "i")).empty)
            detail ~= call.push ? " GitHub refused the push. The connected token needs Contents: Read and write on this repository."
                : " GitHub refused the read. The connected account needs Contents: Read on this repository.";
        const named = args.filter!(a => !a.startsWith("-")).array;
        fail("Git " ~ named[0 .. named.length > 2 ? 2 : $].join(" ") ~ " failed: " ~ (detail.length ? detail : "exit " ~ got.status.to!string));
        assert(0);
    }
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, tempDir, write;
    import headcount.company.homecleanup : removeTreeWithin;

    // Git's own files are read-only, which the plain removal of a tree does not get past.
    // The temporary directory by its real name: a short name for it would read as a link.
    const temp = canonical(tempDir), root = buildPath(temp, "headcount-git-test");
    removeTreeWithin(root, temp);
    scope (exit) removeTreeWithin(root, temp);
    mkdirRecurse(buildPath(root, "a", "b"));

    assert(insidePlace(root, buildPath(root, "a")) && !insidePlace(root, root) && !insidePlace(buildPath(root, "a"), root) && samePlace(root, buildPath(root, "a", "..")));
    assert(samePlace(plainDirectory(buildPath(root, "a", "b")), canonical(buildPath(root, "a", "b"))) && plainDirectory(buildPath(root, "a", "new"), true).length);
    assert(collectExceptionMsg(plainDirectory(buildPath(root, "nowhere"))).startsWith("Directory is inaccessible: "));

    // A call is given nothing that could steer it, and a credential only when one is named.
    auto git = new Git;
    auto env = git.environment(null);
    assert(env["GIT_ALLOW_PROTOCOL"] == "none" && env["GIT_TERMINAL_PROMPT"] == "0" && "GIT_CONFIG_COUNT" !in env);
    auto signed = git.environment(["https"], "ghp_secret");
    assert(signed["GIT_ALLOW_PROTOCOL"] == "https" && signed["GIT_CONFIG_KEY_0"] == "http.extraHeader" && signed["GIT_CONFIG_VALUE_0"] == "Authorization: Basic eC1hY2Nlc3MtdG9rZW46Z2hwX3NlY3JldA==");

    // A repository made, and a worktree of it: the two point at each other, and a directory of something else does not pass.
    const bare = buildPath(root, "repo.git"), tree = buildPath(root, "tree");
    git.must(["init", "--bare", "--quiet", bare]);
    assert(git.must(["--git-dir=" ~ bare, "rev-parse", "--is-bare-repository"]).strip == "true");
    const seed = buildPath(root, "seed");
    git.must(["init", "--quiet", "-b", "master", seed]);
    write(buildPath(seed, "a.txt"), "one\n");
    git.must(["-C", seed, "add", "a.txt"]);
    git.must(["-C", seed, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "One"]);
    git.must(["-C", seed, "push", "--quiet", bare, "master"], GitCall(protocols: ["file"]));
    git.must(["--git-dir=" ~ bare, "worktree", "add", "--quiet", "--", tree, "master"]);
    checkGitLink(plainDirectory(bare), plainDirectory(tree));
    assert(collectExceptionMsg(checkGitLink(plainDirectory(bare), seed)) == "The existing directory has unrelated Git metadata.");
    // A failure says which call failed and why, without any credential it was given.
    const refused = collectExceptionMsg(git.must(["--git-dir=" ~ bare, "rev-parse", "--verify", "--quiet", "refs/heads/ghp_secret"], GitCall(token: "ghp_secret")));
    assert(refused.startsWith("Git rev-parse refs/heads/[token] failed: ") || refused.startsWith("Git rev-parse "), refused);
    assert(!refused.canFind("ghp_secret") || refused.canFind("refs/heads/"), refused);
    // Over a protocol it is not allowed, nothing is fetched.
    assert(collectExceptionMsg(git.must(["--git-dir=" ~ bare, "fetch", "--quiet", seed, "master"])).startsWith("Git fetch "));
    // Stopped in the middle of a call, all that the call had started ends with it.
    version (Posix)
    {
        import core.sys.posix.signal : kill;
        import std.conv : to;
        import std.file : readText;

        auto stopping = new Git;
        const note = buildPath(root, "started");
        string ended;
        auto caller = new Thread({ ended = collectExceptionMsg(stopping.run(["-c", "alias.hang=!sleep 60 & echo $! > '" ~ note ~ "'; wait", "hang"])); });
        caller.start();
        while (caller.isRunning && !(note.exists && readText(note).endsWith("\n"))) Thread.sleep(5.msecs);
        const started = readText(note).strip.to!int;
        assert(kill(started, 0) == 0);
        stopping.stop();
        caller.join();
        foreach (attempt; 0 .. 500)
        {
            if (kill(started, 0) != 0) break;
            Thread.sleep(10.msecs);
        }
        assert(ended == "stopped", ended);
        assert(kill(started, 0) != 0);
    }
    // Once stopped it makes no more calls.
    git.stop();
    assert(collectExceptionMsg(git.run(["--version"])) == "stopped");
}

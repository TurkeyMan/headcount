/**
 * Session homes: the folder a session works from, and the instruction files put in it once.
 *
 * A home is made exclusively and never repaired. Its two instruction files are written under a marker that is
 * removed only when both are in place, so a home left half-made is seen as such and left for an operator.
 * A home that has been used is never changed, save for one small file that keeps npm from walking up out of it.
 */
module headcount.company.homes;

import std.file : exists, FileException, getLinkAttributes, attrIsDir, attrIsFile, attrIsSymlink, getSize, mkdir, mkdirRecurse, readText, remove, rmdir;
import std.path : absolutePath, buildNormalizedPath, buildPath, dirName, isAbsolute, pathSeparator;
import std.string : stripRight, toLower;
import std.typecons : Nullable;

/// The marker a home carries while its instruction files are being written.
enum HOME_PENDING = ".harness-bootstrap.pending";

/// What the second instruction file holds: a pointer to the first, for the runtime that reads that name.
immutable string CLAUDE_HOME_IMPORT = import("CLAUDE.md").stripRight ~ "\n";

/// A manifest that makes a home npm's own prefix, so that npm run there touches nothing above it.
enum HOME_MANIFEST = "{\n  \"name\": \"session-home\",\n  \"private\": true,\n  \"description\": \"Harness session home, not a project. Run git and npm in your own worktree.\"\n}\n";

private enum Kind { missing, file, directory, link }

// What is at a path, without following a link there. A junction counts as a link.
private Kind kindOf(string path)
{
    uint attributes;
    try attributes = getLinkAttributes(path);
    catch (FileException) return Kind.missing;
    if (attrIsSymlink(attributes)) return Kind.link;
    return attrIsDir(attributes) ? Kind.directory : Kind.file;
}

/// Write a file that must not exist yet. Throws `FileException` when something is already there.
void writeNew(string path, string text)
{
    version (Posix)
    {
        import core.sys.posix.fcntl : open, O_CREAT, O_EXCL, O_WRONLY;
        import core.sys.posix.unistd : close, write;
        import std.conv : octal;
        import std.string : toStringz;

        const fd = open(path.toStringz, O_CREAT | O_EXCL | O_WRONLY, octal!644);
        if (fd < 0) throw new FileException(path, "cannot be created: it exists or its folder cannot be written");
        scope (exit) close(fd);
        size_t done;
        while (done < text.length)
        {
            const n = write(fd, text.ptr + done, text.length - done);
            if (n <= 0) throw new FileException(path, "could not be written");
            done += n;
        }
    }
    else
    {
        import core.sys.windows.windows : CloseHandle, CREATE_NEW, CreateFileW, DWORD, FILE_ATTRIBUTE_NORMAL, GENERIC_WRITE, INVALID_HANDLE_VALUE, WriteFile;
        import std.utf : toUTF16z;

        auto handle = CreateFileW(path.toUTF16z, GENERIC_WRITE, 0, null, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, null);
        if (handle == INVALID_HANDLE_VALUE) throw new FileException(path, "cannot be created: it exists or its folder cannot be written");
        scope (exit) CloseHandle(handle);
        DWORD written;
        if (text.length && (!WriteFile(handle, text.ptr, cast(DWORD) text.length, &written, null) || written != text.length)) throw new FileException(path, "could not be written");
    }
}

/// Add the manifest that fences npm in, unless the home has one already or is itself a repository. Never overwrites.
void fence(string home)
{
    if (kindOf(buildPath(home, ".git")) != Kind.missing) return;
    const manifest = buildPath(home, "package.json");
    if (kindOf(manifest) != Kind.missing) return;
    try writeNew(manifest, HOME_MANIFEST);
    catch (FileException)
    {
        // Someone else wrote it between the look and the write; theirs stays.
        if (kindOf(manifest) == Kind.missing) throw new FileException(manifest, "could not be written");
    }
}

/**
 * The value for GIT_CEILING_DIRECTORIES that stops Git started in a home from walking up into a checkout
 * that encloses it. A list already in force is kept after it.
 */
string gitCeiling(string home, string inherited = null)
{
    const ceiling = dirName(buildNormalizedPath(absolutePath(home)));
    return inherited.length ? ceiling ~ pathSeparator ~ inherited : ceiling;
}

/// The nearest folder at or above one that holds `.git`; null when none does. Runs no Git.
string enclosingCheckout(string dir)
{
    for (auto p = buildNormalizedPath(absolutePath(dir));; p = dirName(p))
    {
        if (kindOf(buildPath(p, ".git")) != Kind.missing) return p;
        if (dirName(p) == p) return null;
    }
}

// Both files, under a marker removed only when both exclusive writes have succeeded.
private void publish(string home, string instructions)
{
    writeNew(buildPath(home, HOME_PENDING), "Incomplete instruction scaffold; operator intervention required.\n");
    writeNew(buildPath(home, "AGENTS.md"), instructions);
    writeNew(buildPath(home, "CLAUDE.md"), CLAUDE_HOME_IMPORT);
    remove(buildPath(home, HOME_PENDING));
}

/// What preparing a home found or did.
struct Prepared
{
    bool created;
    Nullable!string snapshot; /// the instructions the home verifiably holds; null when it holds something else
}

/// Make sure a home exists for a session that is told nothing by file. A link someone put there is left alone.
void prepare(string home)
{
    if (kindOf(home) == Kind.link) return;
    mkdirRecurse(home);
    fence(home);
}

/**
 * Prepare a home that is to hold instructions. A new home gets them; an existing one is never changed, and
 * is reported as holding them only when both files are exactly what would have been written.
 */
Prepared prepare(string home, string instructions)
{
    const old = kindOf(home);
    if (old == Kind.link) return Prepared(false);
    if (old == Kind.file) throw new Exception("Session home exists and is not a directory");
    if (old == Kind.missing)
    {
        mkdirRecurse(dirName(buildNormalizedPath(absolutePath(home))));
        // A home that appears between the look and the making belongs to whoever made it.
        try mkdir(home);
        catch (FileException) throw new Exception("Home appeared during bootstrap preparation; preserve it and retry after creation finishes");
        try publish(home, instructions);
        catch (Exception e)
        {
            // Anything that appeared meanwhile keeps the folder from being removed, and is kept.
            try rmdir(home);
            catch (FileException) {}
            throw e;
        }
        fence(home);
        return Prepared(true, Nullable!string(instructions));
    }
    if (kindOf(buildPath(home, HOME_PENDING)) != Kind.missing) throw new Exception("Incomplete home bootstrap; preserve this home and ask the operator to resolve it");
    fence(home);
    bool holds(string name, string expected)
    {
        const path = buildPath(home, name);
        return kindOf(path) == Kind.file && getSize(path) == expected.length && readText(path) == expected;
    }

    return holds("AGENTS.md", instructions) && holds("CLAUDE.md", CLAUDE_HOME_IMPORT) ? Prepared(false, Nullable!string(instructions)) : Prepared(false);
}

// A path as one name for one place, through links.
private string identity(string path)
{
    import headcount.agent.profile : canonical;

    const resolved = canonical(path);
    version (Windows) return resolved.toLower;
    else return resolved;
}

/**
 * Give an existing home under the company's homes folder the instruction files it lacks. Returns what was
 * found or done, in a word or two: nothing is written unless `apply`, and never over a file that is there.
 */
string backfill(string homesRoot, string home, string instructions, bool apply)
{
    import std.regex : matchFirst, regex;

    const root = buildNormalizedPath(absolutePath(homesRoot)), resolved = buildNormalizedPath(absolutePath(home));
    if (!isAbsolute(homesRoot) || !isAbsolute(home) || dirName(resolved) != root || resolved.length <= root.length + 1
        || home[root.length + 1 .. $].matchFirst(regex(`^S-\d+-[a-z0-9][\w-]*$`, "i")).empty) return "outside company homes";
    if (kindOf(homesRoot) != Kind.directory || kindOf(home) != Kind.directory || dirName(identity(home)) != identity(homesRoot)) return "missing or unsafe home";
    if (kindOf(buildPath(home, HOME_PENDING)) != Kind.missing) return "incomplete publication";
    if (kindOf(buildPath(home, "AGENTS.md")) != Kind.missing || kindOf(buildPath(home, "CLAUDE.md")) != Kind.missing) return "instruction file already exists";
    if (!apply) return "ready";
    publish(home, instructions);
    return "created";
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : rmdirRecurse, tempDir, write;

    const root = buildPath(tempDir, "headcount-homes-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    const homes = buildPath(root, "homes");

    // A new home gets both instruction files and the npm fence, with no marker left behind.
    const home = buildPath(homes, "S-1-ada");
    auto made = prepare(home, "Be brief.\n");
    assert(made.created && made.snapshot.get == "Be brief.\n" && readText(buildPath(home, "AGENTS.md")) == "Be brief.\n" && readText(buildPath(home, "CLAUDE.md")) == CLAUDE_HOME_IMPORT);
    assert(readText(buildPath(home, "package.json")) == HOME_MANIFEST && !exists(buildPath(home, HOME_PENDING)));

    // A used home is never changed: it is reported as holding the instructions only when it holds exactly them.
    assert(prepare(home, "Be brief.\n") == Prepared(false, Nullable!string("Be brief.\n")));
    assert(prepare(home, "Be long.\n") == Prepared(false) && readText(buildPath(home, "AGENTS.md")) == "Be brief.\n");
    write(buildPath(home, HOME_PENDING), "x");
    assert(collectExceptionMsg(prepare(home, "Be brief.\n")) == "Incomplete home bootstrap; preserve this home and ask the operator to resolve it");
    assert(collectExceptionMsg(writeNew(buildPath(home, "AGENTS.md"), "other")).length && readText(buildPath(home, "AGENTS.md")) == "Be brief.\n");

    // A home that is a repository is not fenced; one told nothing by file is only made and fenced.
    const repo = buildPath(homes, "S-2-bob");
    mkdirRecurse(buildPath(repo, ".git"));
    prepare(repo);
    assert(!exists(buildPath(repo, "package.json")) && enclosingCheckout(buildPath(repo, "a", "b")) == repo);
    const plain = buildPath(homes, "S-3-cy");
    prepare(plain);
    assert(exists(buildPath(plain, "package.json")) && !exists(buildPath(plain, "AGENTS.md")));
    assert(gitCeiling(plain) == homes && gitCeiling(plain, "/x") == homes ~ pathSeparator ~ "/x");

    // Backfill fills only blank homes directly under the company's homes folder, and only when told to apply.
    assert(backfill(homes, plain, "Hi\n", false) == "ready" && !exists(buildPath(plain, "AGENTS.md")));
    assert(backfill(homes, plain, "Hi\n", true) == "created" && readText(buildPath(plain, "AGENTS.md")) == "Hi\n" && !exists(buildPath(plain, HOME_PENDING)));
    assert(backfill(homes, plain, "Hi\n", true) == "instruction file already exists" && backfill(homes, home, "Hi\n", true) == "incomplete publication");
    assert(backfill(homes, buildPath(homes, "S-9-gone"), "Hi\n", true) == "missing or unsafe home" && backfill(homes, buildPath(homes, "other"), "Hi\n", true) == "outside company homes");
    assert(backfill(homes, buildPath(root, "S-1-ada"), "Hi\n", true) == "outside company homes" && backfill(homes, buildPath(plain, "S-4-x"), "Hi\n", true) == "outside company homes");
}

/// Company-local storage layout. This is not a scheduler or host lease.
module headcount.company.context;

import std.algorithm : startsWith, endsWith;
import std.array : array, join;
import std.digest.sha : sha256Of, toHexString, LetterCase;
import std.exception : enforce;
import std.file : exists, tempDir, isSymlink;
import std.path : absolutePath, buildNormalizedPath, buildPath, dirName, baseName, dirSeparator;
import std.process : environment;
import std.string : toLower, strip;

/// Identity key of a company root. Windows roots differing only by case are the same company.
string companyRootKey(string home)
{
    auto root = resolvePath(home);
    version (Windows) return root.toLower;
    else return root;
}

/// Absolute, normalised form of a path, like Node's `path.resolve`.
string resolvePath(string path)
{
    return buildNormalizedPath(absolutePath(path));
}

/// Set by test fixtures. While set, only homes inside the OS temp directory resolve.
enum FIXTURE_MARKER = "HARNESS_FIXTURE_HOME_ONLY";

private Exception refuse(string home, string why)
{
    return new Exception("Test fixture refused company home " ~ home ~ ": " ~ FIXTURE_MARKER
        ~ " is set, so the home must be a disposable directory inside " ~ osTempDir() ~ " (" ~ why ~ ").");
}

private string osTempDir()
{
    auto t = tempDir();
    while (t.length > 1 && (t[$ - 1] == '/' || t[$ - 1] == '\\') && !(t.length == 3 && t[1] == ':')) t = t[0 .. $ - 1];
    return t;
}

/// Resolve an existing path through every link to where writes would really land. Throws when it cannot be resolved.
string realPath(string path)
{
    version (Windows)
    {
        import core.sys.windows.windows;
        import std.utf : toUTF16z, toUTF8;

        auto h = CreateFileW(path.toUTF16z, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, null,
            OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, null);
        if (h == INVALID_HANDLE_VALUE) throw new RealPathException(GetLastError());
        scope (exit) CloseHandle(h);
        wchar[1024] buf;
        auto n = GetFinalPathNameByHandleW(h, buf.ptr, cast(DWORD) buf.length, 0);
        if (n == 0 || n >= buf.length) throw new RealPathException(GetLastError());
        auto s = buf[0 .. n].toUTF8;
        if (s.startsWith(`\\?\UNC\`)) s = `\\` ~ s[8 .. $];
        else if (s.startsWith(`\\?\`)) s = s[4 .. $];
        return s;
    }
    else
    {
        import core.stdc.errno : errno;
        import core.stdc.stdlib : free;
        import core.sys.posix.stdlib : realpath;
        import std.string : toStringz, fromStringz;

        auto p = realpath(path.toStringz, null);
        if (p is null) throw new RealPathException(errno);
        scope (exit) free(p);
        return p.fromStringz.idup;
    }
}

private final class RealPathException : Exception
{
    uint code;
    this(uint code)
    {
        import std.conv : to;

        super("error " ~ code.to!string);
        this.code = code;
    }

    bool missing() const
    {
        version (Windows) return code == 2 || code == 3; // file or path not found
        else
        {
            import core.stdc.errno : ENOENT;

            return code == ENOENT;
        }
    }
}

/**
 * Where a home would really be written: the nearest existing ancestor resolved through links, plus the
 * not-yet-created suffix. Fails closed on anything other than a plainly missing component, including a
 * dangling link (its target, not its name, would receive writes).
 */
string canonicalHomeKey(string path, string home = null)
{
    if (home is null) home = path;
    auto current = resolvePath(path);
    string[] missing;
    for (;;)
    {
        try
            return companyRootKey(buildPath([realPath(current)] ~ missing));
        catch (RealPathException e)
        {
            if (!e.missing) throw refuse(home, "cannot resolve " ~ current ~ ": " ~ e.msg);
            bool dangling;
            try dangling = isSymlink(current);
            catch (Exception) dangling = false;
            if (dangling) throw refuse(home, current ~ " is a link whose target does not exist");
            auto parent = dirName(current);
            if (parent == current) throw refuse(home, "no existing ancestor");
            missing = baseName(current) ~ missing;
            current = parent;
        }
    }
}

/// True when home resolves strictly inside the canonical OS temp directory.
bool insideTemp(string home)
{
    string temp;
    try temp = companyRootKey(realPath(osTempDir()));
    catch (RealPathException e) throw refuse(home, "cannot resolve temp directory: " ~ e.msg);
    auto key = canonicalHomeKey(home);
    // Equality first: a filesystem-root temp already ends with a separator, so prefixing alone would accept it.
    if (key == temp || key ~ dirSeparator == temp) return false;
    return key.startsWith(temp.endsWith(dirSeparator) ? temp : temp ~ dirSeparator);
}

private void assertFixtureHome(string home)
{
    if (environment.get(FIXTURE_MARKER, "").length == 0) return;
    if (!insideTemp(home)) throw refuse(home, "it resolves outside the temp directory");
}

// The id a company's own record holds; null when there is no company in this database yet.
private string recordedId(string dbPath)
{
    import d2sqlite3 : Database, SQLITE_OPEN_READWRITE;

    if (!exists(dbPath)) return null;
    auto db = Database(dbPath, SQLITE_OPEN_READWRITE);
    scope (exit) db.close();
    db.run("PRAGMA busy_timeout=5000");
    if (db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='company'").empty) return null;
    auto row = db.execute("SELECT id FROM company WHERE singleton=1");
    return row.empty ? null : row.front.peek!string(0);
}

/// One company's identity and file roots.
final class CompanyContext
{
    immutable string home, dbPath, homesDir, logsDir, attachmentsDir, vaultDir, recordsDir, accountsDir,
        configPath, hostAlivePath, hostRestartPath;

    private string id_;

    /// The company in a home: known by the id given, else the one its record holds, else one made from the folder.
    this(string home, string id = null)
    {
        this.home = resolvePath(home);
        assertFixtureHome(this.home);
        dbPath = buildPath(this.home, "harness.db");
        if (id is null) id = recordedId(dbPath);
        id_ = id !is null ? id
            : "home-" ~ toHexString!(LetterCase.lower)(sha256Of(companyRootKey(this.home)))[0 .. 24].idup;
        enforce(id_.strip.length, "Company identity must not be empty.");
        homesDir = buildPath(this.home, "homes");
        logsDir = buildPath(this.home, "logs");
        attachmentsDir = buildPath(this.home, "attachments");
        vaultDir = buildPath(this.home, "vault");
        recordsDir = buildPath(this.home, "records");
        accountsDir = buildPath(this.home, "accounts");
        configPath = buildPath(this.home, "config.json");
        hostAlivePath = buildPath(this.home, "host.alive");
        hostRestartPath = buildPath(this.home, "host.restart");
    }

    string id() const => id_;

    /// Take the id the company was founded with. Done once, before anything is kept under the one it had.
    package void settle(string id)
    {
        id_ = id;
    }

    /// Override inherited company selection in a child's environment.
    string[string] childEnv(string[string] env) const
    {
        auto r = env.dup;
        r["HARNESS_HOME"] = home;
        r["HARNESS_COMPANY"] = id;
        return r;
    }
}

/// The company selected by `HARNESS_HOME`, else the one inside the server's home, else `data` beside the executable.
CompanyContext defaultCompany()
{
    import std.file : thisExePath;

    static CompanyContext cached;
    if (cached is null)
    {
        const serveHome = environment.get("HARNESS_SERVE_HOME", null);
        cached = new CompanyContext(environment.get("HARNESS_HOME", serveHome.length ? buildPath(serveHome, "company") : buildPath(dirName(thisExePath()), "data")),
            environment.get("HARNESS_COMPANY", null));
    }
    return cached;
}

unittest
{
    auto home = buildPath(tempDir(), "headcount-company-test");
    auto c = new CompanyContext(home);
    assert(c.id.startsWith("home-") && c.id.length == 29);
    assert(c.dbPath == buildPath(resolvePath(home), "harness.db"));
    assert(new CompanyContext(home, "acme").id == "acme");
    version (Windows) assert(new CompanyContext(home.toLower).id == c.id);
    string[string] expected = ["A": "b", "HARNESS_HOME": c.home, "HARNESS_COMPANY": c.id];
    assert(c.childEnv(["A": "b"]) == expected);

    // A not-yet-created home inside temp is accepted; one outside is refused.
    assert(insideTemp(buildPath(home, "missing", "deeper")));
    assert(!insideTemp(tempDir()));
    assert(!insideTemp(dirName(osTempDir())));
}

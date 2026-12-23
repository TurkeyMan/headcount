/**
 * Where a company's GitHub tokens are kept: a private directory outside its database, one small file for
 * each account.
 *
 * The database names an account's token by an opaque reference, `github-pat:<uuid>`; the token itself is in
 * `<uuid>.json` as `{"company":…,"token":…}`. A file says which company it belongs to, so that several
 * companies can share the directory and none reads another's. A file is written whole under another name and
 * then put in place, so a reader finds a whole file or none.
 */
module headcount.forge.tokens;

import std.file : dirEntries, exists, getSize, isDir, isFile, mkdirRecurse, readText, remove, rename, SpanMode, write;
import std.path : baseName, buildPath, isAbsolute;
import std.regex : ctRegex, matchFirst;
import std.typecons : Nullable;

import headcount.company.types : fail;
import headcount.rawjson : quoted, Raw;

/// Whether a text has the form of a GitHub token.
bool isToken(string text)
{
    return !text.matchFirst(ctRegex!`^(?:github_pat_[A-Za-z0-9_]{1,500}|ghp_[A-Za-z0-9]{1,500}|[a-f0-9]{40})$`).empty;
}

/// A new reference, for an account about to be given a token.
string newTokenRef()
{
    import std.uuid : randomUUID;

    return "github-pat:" ~ randomUUID().toString;
}

/// Whether a reference names a token kept here.
bool isTokenRef(string reference) => !reference.matchFirst(ctRegex!`^github-pat:[a-f0-9-]{36}$`).empty;

final class TokenStore
{
    immutable string directory;

    this(string directory)
    {
        this.directory = directory;
    }

    private string file(string reference) const
    {
        auto m = reference.matchFirst(ctRegex!`^github-pat:([a-f0-9-]{36})$`);
        if (m.empty || !isAbsolute(directory)) throw new Exception("Invalid GitHub token store path");
        return buildPath(directory, m[1] ~ ".json");
    }

    // On POSIX the directory and its files are for their owner alone. On Windows they are as private as the place they are kept.
    private static void mustBePrivate(string path, string what)
    {
        version (Posix)
        {
            import std.file : getAttributes;

            if (getAttributes(path) & 0x3f) throw new Exception(what ~ " must be private");
        }
    }

    private void checkDirectory() const
    {
        if (!isAbsolute(directory)) throw new Exception("Invalid GitHub token store path");
        if (!directory.isDir) throw new Exception("GitHub token directory must be private");
        mustBePrivate(directory, "GitHub token directory");
    }

    private static struct Entry
    {
        string company, token;
    }

    private static Entry entry(string path)
    {
        if (!path.isFile || getSize(path) > 2048) throw new Exception("GitHub token file must be private");
        mustBePrivate(path, "GitHub token file");
        auto row = Raw(readText(path));
        if (!row["company"].isString || !row["token"].isString || !isToken(row["token"].str)) throw new Exception("Invalid GitHub token entry");
        return Entry(row["company"].str, row["token"].str);
    }

    /// A company's token; null when there is none under that reference.
    Nullable!string read(string company, string reference) const
    {
        string path;
        try path = file(reference);
        catch (Exception) fail("Serve could not read the GitHub credential store.");
        if (!directory.exists || !path.exists) return Nullable!string.init;
        try
        {
            checkDirectory();
            const row = entry(path);
            if (row.company != company) throw new Exception("Invalid GitHub token entry");
            return Nullable!string(row.token);
        }
        catch (Exception) fail("Serve could not read the GitHub credential store.");
        assert(0);
    }

    private static string companyKey(string company)
    {
        import std.digest : toHexString;
        import std.digest.sha : sha256Of;
        import std.string : toLower;

        return sha256Of(company).toHexString.idup.toLower;
    }

    /// Keep a token for a company.
    void put(string company, string reference, string token)
    {
        import std.uuid : randomUUID;

        try
        {
            const path = file(reference);
            mkdirRecurse(directory);
            version (Posix)
            {
                import std.file : setAttributes;

                setAttributes(directory, 448); // 0700
            }
            checkDirectory();
            const temporary = buildPath(directory, companyKey(company) ~ "-" ~ randomUUID().toString ~ ".tmp");
            scope (exit) if (temporary.exists) remove(temporary);
            write(temporary, `{"company":` ~ quoted(company) ~ `,"token":` ~ quoted(token) ~ `}`);
            version (Posix)
            {
                import std.file : setAttributes;

                setAttributes(temporary, 384); // 0600
            }
            rename(temporary, path);
        }
        catch (Exception) fail("Serve could not save the GitHub credential.");
    }

    /// Forget a company's token.
    void drop(string company, string reference)
    {
        if (read(company, reference).isNull) return;
        try remove(file(reference));
        catch (Exception) fail("Serve could not remove the GitHub credential. Serve will retry on restart.");
    }

    /**
     * Remove what a company no longer names: its tokens whose reference is not among `live`, and files it left
     * half written. Whoever calls holds the company's database, so that no account is being given a token meanwhile.
     */
    void reconcile(string company, const bool[string] live)
    {
        if (!directory.exists) return;
        checkDirectory();
        const key = companyKey(company);
        bool incomplete;
        string[] names;
        foreach (e; dirEntries(directory, SpanMode.shallow))
            if (e.isFile) names ~= e.name;
        foreach (path; names)
        {
            try
            {
                const name = baseName(path);
                auto temporary = name.matchFirst(ctRegex!`^([a-f0-9]{64})-[a-f0-9-]{36}\.tmp$`);
                if (!temporary.empty)
                {
                    if (temporary[1] == key) remove(path);
                    continue;
                }
                auto kept = name.matchFirst(ctRegex!`^([a-f0-9-]{36})\.json$`);
                if (!kept.empty && ("github-pat:" ~ kept[1]) !in live && entry(path).company == company) remove(path);
            }
            catch (Exception)
            {
                // Another company's server may just have removed the file.
                if (path.exists) incomplete = true;
            }
        }
        if (incomplete) throw new Exception("Could not check every GitHub credential file");
    }
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : rmdirRecurse, tempDir;

    assert(isToken("ghp_abcDEF123") && isToken("github_pat_11A_b") && isToken("0123456789abcdef0123456789abcdef01234567") && !isToken("ghp_") && !isToken("token with spaces"));
    const root = buildPath(tempDir, "headcount-token-store-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    auto store = new TokenStore(buildPath(root, "github-credentials"));
    const first = newTokenRef(), second = newTokenRef();
    assert(isTokenRef(first) && !isTokenRef("github-app:1:x") && first != second);

    // Nothing is there until it is put; what is put is read back by its company alone.
    assert(store.read("acme", first).isNull);
    store.put("acme", first, "ghp_one");
    store.put("acme", second, "ghp_two");
    assert(store.read("acme", first).get == "ghp_one" && store.read("acme", second).get == "ghp_two");
    assert(collectExceptionMsg(store.read("other", first)) == "Serve could not read the GitHub credential store.");
    assert(collectExceptionMsg(store.read("acme", "github-pat:../x")) == "Serve could not read the GitHub credential store.");
    // The file is what the earlier server wrote, so each reads the other's.
    assert(readText(buildPath(store.directory, first["github-pat:".length .. $] ~ ".json")) == `{"company":"acme","token":"ghp_one"}`);

    // A company's leftovers go; another company's stay.
    const others = newTokenRef();
    store.put("other", others, "ghp_three");
    write(buildPath(store.directory, TokenStore.companyKey("acme") ~ "-" ~ first["github-pat:".length .. $] ~ ".tmp"), "half");
    store.reconcile("acme", [first: true]);
    assert(store.read("acme", first).get == "ghp_one" && store.read("acme", second).isNull && store.read("other", others).get == "ghp_three");
    assert(dirEntries(store.directory, "*.tmp", SpanMode.shallow).empty);
    store.drop("acme", first);
    store.drop("acme", first);
    assert(store.read("acme", first).isNull);
}

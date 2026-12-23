/**
 * The on-disk store an account's client reads, and a fingerprint of it.
 *
 * A session a backend created lives in the profile it was created in. The fingerprint is stored with the
 * session, so that a later turn can tell whether the account still points to that store. It holds no
 * sign-in material: only the account, the directory's name and the directory's identity on its volume.
 */
module headcount.agent.profile;

import std.path : absolutePath, baseName, buildNormalizedPath, buildPath, dirName;

import headcount.agent : Account, AccountKind, backendOf;

/// The home directory of the user the server runs as.
string userHome()
{
    import std.process : environment;

    version (Windows) return environment.get("USERPROFILE", "");
    else return environment.get("HOME", "");
}

/// The directory an account's client reads: its own profile directory, or the client's default.
string profileDir(const Account a)
{
    return a.kind == AccountKind.profile ? a.value : backendOf(a).defaultProfileDir();
}

/// A fingerprint of the account and the store it points to now.
string nativeProfile(const Account a)
{
    import std.conv : to;
    import std.digest.sha : LetterCase, sha256Of, toHexString;
    import std.uni : toLower;
    import vibe.data.json : Json;

    const dir = profileDir(a);
    auto canonical = canonical(dir);
    if (!canonical.length) canonical = buildNormalizedPath(absolutePath(dir));
    const identity = directoryIdentity(canonical);
    version (Windows) const path = canonical.toLower;
    else const path = canonical;
    const key = Json([Json(a.id.value), Json(a.provider), Json(cast(string) a.kind), Json(path), identity.length ? Json(identity) : Json(null)]).toString;
    return toHexString!(LetterCase.lower)(sha256Of(key)).idup;
}

/// The real name of a path, through links, keeping the part of it that does not exist yet. Null when it cannot be read.
string canonical(string path)
{
    auto current = buildNormalizedPath(absolutePath(path));
    string[] missing;
    for (;;)
    {
        bool absent;
        const resolved = realName(current, absent);
        if (resolved.length) return missing.length ? buildPath(resolved ~ missing) : resolved;
        if (!absent || dirName(current) == current) return null;
        missing = baseName(current) ~ missing;
        current = dirName(current);
    }
}

version (Windows)
{
    import core.sys.windows.windows;

    private extern (Windows) DWORD GetFinalPathNameByHandleW(HANDLE, LPWSTR, DWORD, DWORD) nothrow @nogc;

    private HANDLE open(string path, out bool absent)
    {
        import std.utf : toUTF16z;

        auto h = CreateFileW(path.toUTF16z, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, null, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, null);
        if (h == INVALID_HANDLE_VALUE)
        {
            const why = GetLastError();
            absent = why == ERROR_FILE_NOT_FOUND || why == ERROR_PATH_NOT_FOUND;
        }
        return h;
    }

    private string realName(string path, out bool absent)
    {
        import std.algorithm : startsWith;
        import std.conv : to;

        auto h = open(path, absent);
        if (h == INVALID_HANDLE_VALUE) return null;
        scope (exit) CloseHandle(h);
        wchar[1024] buffer;
        const n = GetFinalPathNameByHandleW(h, buffer.ptr, cast(DWORD) buffer.length, 0);
        if (n == 0 || n >= buffer.length) return null;
        const name = buffer[0 .. n].to!string;
        return name.startsWith(`\\?\UNC\`) ? `\\` ~ name[8 .. $] : name.startsWith(`\\?\`) ? name[4 .. $] : name;
    }

    // The volume and file numbers of a directory, as "volume:file"; null when it is not a directory that can be read.
    private string directoryIdentity(string path)
    {
        import std.conv : to;

        bool absent;
        auto h = open(path, absent);
        if (h == INVALID_HANDLE_VALUE) return null;
        scope (exit) CloseHandle(h);
        BY_HANDLE_FILE_INFORMATION info;
        if (!GetFileInformationByHandle(h, &info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) return null;
        return info.dwVolumeSerialNumber.to!string ~ ":" ~ ((cast(ulong) info.nFileIndexHigh << 32) | info.nFileIndexLow).to!string;
    }
}
else
{
    private string realName(string path, out bool absent)
    {
        import core.stdc.errno : ENOENT, errno;
        import core.stdc.stdlib : free;
        import core.sys.posix.stdlib : realpath;
        import std.string : fromStringz, toStringz;

        auto found = realpath(path.toStringz, null);
        if (found is null)
        {
            absent = errno == ENOENT;
            return null;
        }
        scope (exit) free(found);
        return found.fromStringz.idup;
    }

    private string directoryIdentity(string path)
    {
        import core.sys.posix.sys.stat : S_ISDIR, stat, stat_t;
        import std.conv : to;
        import std.string : toStringz;

        stat_t s;
        if (stat(path.toStringz, &s) != 0 || !S_ISDIR(s.st_mode)) return null;
        return s.st_dev.to!string ~ ":" ~ s.st_ino.to!string;
    }
}

unittest
{
    import std.file : mkdirRecurse, rmdirRecurse, tempDir;
    import headcount.company.types : AccountId;

    const root = buildPath(tempDir, "headcount-profile-test");
    mkdirRecurse(buildPath(root, "a"));
    scope (exit) rmdirRecurse(root);

    // A path keeps the part that does not exist yet; the fingerprint follows the account, the directory and whether it is there.
    assert(baseName(canonical(buildPath(root, "a", "later", "x"))) == "x" && canonical(buildPath(root, "a")).length);
    Account a = {id: AccountId(3), name: "a", provider: "claude", kind: AccountKind.profile, value: buildPath(root, "a")};
    const print = nativeProfile(a);
    assert(print.length == 64 && print == nativeProfile(a));
    Account other = a;
    other.id = AccountId(4);
    Account gone = a;
    gone.value = buildPath(root, "gone");
    assert(nativeProfile(other) != print && nativeProfile(gone) != print && nativeProfile(gone).length == 64);
}

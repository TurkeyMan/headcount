/**
 * Putting a fetched file where the session that asked for it finds it.
 *
 * A file is fetched into a folder of the server's own and then given a name in the `forge-downloads` folder
 * of the session's home, by a hard link: the file appears whole, and a name already there is never replaced.
 * An agent can change its own home while a fetch runs, so nothing is taken on trust from a path. The home and
 * the folder are told by what the file system says they are; neither may be a link; and when the file is put
 * in place both are held open, checked to be the same two folders still, and looked at again afterwards.
 */
module headcount.host.downloads;

import std.conv : to;
import std.path : buildPath, isAbsolute;

import headcount.company.forgeartifacts : DOWNLOAD_DIR;
import headcount.company.types : fail;
import headcount.forge.repository : DownloadKind;

/// What a file or a folder is to its file system, whatever path leads to it.
struct FileId
{
    ulong volume, index;
    bool folder; /// a folder, and not a link to one
    bool found;

    bool same(const FileId other) const => found && other.found && volume == other.volume && index == other.index;
}

/// A session's folder for fetched files and the home it is in, by path and by what each was when it was checked.
struct Folder
{
    string home, dir;
    FileId homeId, dirId;
}

/// A plain name for a fetched file: its kind, the number its forge gives it, and what is fit to keep of the name it has there.
string downloadName(DownloadKind kind, long id, string name, int attempt)
{
    import std.array : appender;
    import std.ascii : isAlphaNum;
    import std.regex : ctRegex, matchFirst;
    import std.string : stripLeft, stripRight;
    import std.uni : icmp;

    auto o = appender!string;
    bool gap;
    foreach (dchar c; name)
    {
        const keep = c < 0x80 && (isAlphaNum(cast(char) c) || c == '.' || c == '_' || c == '-');
        if (!keep && gap) continue;
        gap = !keep;
        o ~= keep ? cast(char) c : '_';
    }
    string safe = o.data;
    while (safe.length && (safe[0] == '.' || safe[0] == '_' || safe[0] == '-')) safe = safe[1 .. $];
    while (safe.length && (safe[$ - 1] == '.' || safe[$ - 1] == ' ')) safe = safe[0 .. $ - 1];
    if (safe.length > 100) safe = safe[0 .. 100];
    const zip = kind == DownloadKind.artifact;
    if (zip && safe.length >= 4 && !icmp(safe[$ - 4 .. $], ".zip")) safe = safe[0 .. $ - 4];
    string extension = zip ? ".zip" : null;
    if (!zip)
    {
        auto m = safe.matchFirst(ctRegex!`\.[A-Za-z0-9]{1,10}$`);
        if (!m.empty) extension = m[0];
    }
    string stem = extension.length && !zip ? safe[0 .. $ - extension.length] : safe;
    if (!stem.length) stem = cast(string) kind;
    return cast(string) kind ~ "-" ~ id.to!string ~ "-" ~ stem ~ (attempt > 1 ? "-" ~ attempt.to!string : "") ~ extension;
}

version (Windows)
{
    import core.sys.windows.windows;
    import std.utf : toUTF16z;

    // Open what a path names, itself and not what it may link to, to ask about it or to hold it.
    private HANDLE open(string path, bool hold)
    {
        // Held without leave to delete, a folder can be neither moved nor removed meanwhile.
        return CreateFileW(path.toUTF16z, hold ? FILE_LIST_DIRECTORY : 0, hold ? FILE_SHARE_READ | FILE_SHARE_WRITE : FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, null,
            OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, null);
    }

    private FileId identity(HANDLE h)
    {
        BY_HANDLE_FILE_INFORMATION info;
        if (h == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(h, &info)) return FileId.init;
        return FileId(info.dwVolumeSerialNumber, (cast(ulong) info.nFileIndexHigh << 32) | info.nFileIndexLow,
            (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) && !(info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT), true);
    }

    /// What a path names now; not found when it names nothing.
    FileId identity(string path)
    {
        auto h = open(path, false);
        if (h == INVALID_HANDLE_VALUE) return FileId.init;
        scope (exit) CloseHandle(h);
        return identity(h);
    }

    private string codeOf(DWORD error)
    {
        switch (error)
        {
        case ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND: return "ENOENT";
        case ERROR_NOT_SAME_DEVICE: return "EXDEV";
        case ERROR_ACCESS_DENIED: return "EPERM";
        case ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED: return "ENOTSUP";
        case 1142: return "EMLINK"; // ERROR_TOO_MANY_LINKS
        default: return "E" ~ error.to!string;
        }
    }

    /**
     * Give a fetched file the first free of some names in a session's folder. The folder and its home are held
     * open meanwhile and must be the two that were checked; the file must be the one that was written. Returns
     * the name used, or in `code` why none was: CHANGED, FULL, or what the file system refused with.
     */
    string place(const Folder folder, string staged, const FileId stagedId, const string[] names, out string code)
    {
        auto dir = open(folder.dir, true), home = open(folder.home, true);
        scope (exit)
        {
            if (dir != INVALID_HANDLE_VALUE) CloseHandle(dir);
            if (home != INVALID_HANDLE_VALUE) CloseHandle(home);
        }
        const held = identity(dir);
        if (!held.same(folder.dirId) || !held.folder || !identity(home).same(folder.homeId) || !identity(staged).same(stagedId))
        {
            code = "CHANGED";
            return null;
        }
        foreach (name; names)
        {
            const path = buildPath(folder.dir, name);
            if (!CreateHardLinkW(path.toUTF16z, staged.toUTF16z, null))
            {
                const error = GetLastError();
                if (error == ERROR_ALREADY_EXISTS || error == ERROR_FILE_EXISTS) continue;
                code = codeOf(error);
                return null;
            }
            // If the path no longer leads to the folder held, its caller could not find the file there: it is taken back.
            if (!identity(folder.dir).same(folder.dirId) || !identity(path).same(stagedId))
            {
                if (identity(path).same(stagedId)) DeleteFileW(path.toUTF16z);
                code = "CHANGED";
                return null;
            }
            return name;
        }
        code = "FULL";
        return null;
    }
}
else version (Posix)
{
    import core.stdc.errno;
    import core.sys.posix.fcntl : AT_FDCWD, O_DIRECTORY, O_NOFOLLOW, O_RDONLY, open;
    import core.sys.posix.sys.stat : fstat, fstatat, lstat, S_ISDIR, stat_t;
    import core.sys.posix.unistd : close, linkat, unlinkat;
    import std.string : toStringz;

    private FileId identity(const ref stat_t s) => FileId(s.st_dev, s.st_ino, S_ISDIR(s.st_mode), true);

    /// What a path names now, itself and not what it may link to; not found when it names nothing.
    FileId identity(string path)
    {
        stat_t s;
        return lstat(path.toStringz, &s) ? FileId.init : identity(s);
    }

    private string codeOf(int error)
    {
        switch (error)
        {
        case ENOENT: return "ENOENT";
        case EXDEV: return "EXDEV";
        case EPERM: return "EPERM";
        case ENOTSUP: return "ENOTSUP";
        case ENOSYS: return "ENOSYS";
        case EMLINK: return "EMLINK";
        default: return "E" ~ error.to!string;
        }
    }

    /**
     * Give a fetched file the first free of some names in a session's folder. The folder is held open meanwhile
     * and the name is made in the folder held, wherever its path may come to lead; it and the home above it
     * must be the two that were checked, and the file the one that was written. Returns the name used, or in
     * `code` why none was: CHANGED, FULL, or what the file system refused with.
     */
    string place(const Folder folder, string staged, const FileId stagedId, const string[] names, out string code)
    {
        const dir = open(folder.dir.toStringz, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
        if (dir < 0)
        {
            code = "CHANGED";
            return null;
        }
        scope (exit) close(dir);
        stat_t here, above;
        if (fstat(dir, &here) || fstatat(dir, "..", &above, 0) || !identity(here).same(folder.dirId) || !identity(above).same(folder.homeId) || !identity(staged).same(stagedId))
        {
            code = "CHANGED";
            return null;
        }
        foreach (name; names)
        {
            if (linkat(AT_FDCWD, staged.toStringz, dir, name.toStringz, 0))
            {
                if (errno == EEXIST) continue;
                code = codeOf(errno);
                return null;
            }
            // If the path no longer leads to the folder held, its caller could not find the file there: it is taken back.
            if (!identity(folder.dir).same(folder.dirId))
            {
                unlinkat(dir, name.toStringz, 0);
                code = "CHANGED";
                return null;
            }
            return name;
        }
        code = "FULL";
        return null;
    }
}

/**
 * A session's folder for fetched files, made if it is not there. Neither the home nor the folder may be a
 * link, and so the folder is the one in that home and nowhere else. Making it is the only step taken by
 * path alone, and can do no more than make an empty folder.
 */
Folder downloadFolder(string home)
{
    import std.file : exists, mkdir;

    if (!isAbsolute(home)) fail("The session home is not an absolute path.");
    const homeId = identity(home);
    if (!homeId.folder) fail("Your session home is missing or is a link.");
    const dir = buildPath(home, DOWNLOAD_DIR);
    try mkdir(dir);
    catch (Exception)
    {
        // One already there is looked at next; anything else shows there too.
    }
    const dirId = identity(dir);
    if (!dirId.folder) fail(DOWNLOAD_DIR ~ " in your session home is not a plain folder. Remove it and request the download again.");
    return Folder(home, dir, homeId, dirId);
}

/// The server's own folder for fetches under way, in the company's home, where no session reaches.
string stagingFolder(string companyHome)
{
    import std.file : mkdirRecurse;

    const dir = buildPath(companyHome, "forge-staging");
    mkdirRecurse(dir);
    if (!identity(dir).folder) fail("Serve's forge-staging folder is not a plain folder. An operator must remove it.");
    return dir;
}

/// The name a fetched file was given, or the refusal that fits why it was given none.
string placed(string name, string code)
{
    import std.algorithm : canFind;

    if (name.length) return name;
    if (code == "CHANGED" || code == "ENOENT")
        fail("Your session home or its " ~ DOWNLOAD_DIR ~ " folder changed during the download, so Serve did not publish it. Request the download again.");
    if (code == "FULL") fail("Too many downloads of this file already exist in " ~ DOWNLOAD_DIR ~ ". Remove some and try again.");
    if (code == "EXDEV") fail("Your session home is on a different drive from the company home, where Serve stages downloads, so it cannot publish there.");
    if (["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"].canFind(code))
        fail("Your session home's file system cannot make hard links, which Serve needs to publish a download whole without replacing files.");
    fail("Serve could not publish the download (" ~ code ~ ").");
    assert(0);
}

unittest
{
    import std.algorithm : startsWith;
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, readText, remove, rename, rmdirRecurse, tempDir, write;

    assert(downloadName(DownloadKind.artifact, 7, "build logs (linux).ZIP", 1) == "artifact-7-build_logs_linux_.zip");
    assert(downloadName(DownloadKind.asset, 8, "../..\\tool-1.2.tar.gz", 3) == "asset-8-tool-1.2.tar-3.gz" && downloadName(DownloadKind.asset, 9, "…", 1) == "asset-9-asset");
    assert(downloadName(DownloadKind.asset, 9, ".hidden", 1) == "asset-9-hidden" && downloadName(DownloadKind.artifact, 9, "", 2) == "artifact-9-artifact-2.zip");

    const root = buildPath(tempDir, "headcount-downloads-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    const home = buildPath(root, "homes", "S-1"), staging = stagingFolder(root);
    mkdirRecurse(home);
    assert(collectExceptionMsg(downloadFolder("relative")) == "The session home is not an absolute path.");
    assert(collectExceptionMsg(downloadFolder(buildPath(root, "none"))) == "Your session home is missing or is a link.");
    const folder = downloadFolder(home);
    assert(folder.dirId.folder && identity(folder.dir).same(folder.dirId) && !folder.dirId.same(folder.homeId) && downloadFolder(home).dirId.same(folder.dirId));

    // A file is given the first free name, whole, and a name already there is left as it is.
    const staged = buildPath(staging, "download-1-abc.part");
    write(staged, "bytes");
    const stagedId = identity(staged);
    string code;
    assert(place(folder, staged, stagedId, ["a.zip", "a-2.zip"], code) == "a.zip" && readText(buildPath(folder.dir, "a.zip")) == "bytes");
    assert(place(folder, staged, stagedId, ["a.zip", "a-2.zip"], code) == "a-2.zip" && place(folder, staged, stagedId, ["a.zip", "a-2.zip"], code) is null && code == "FULL");
    assert(collectExceptionMsg(placed(null, code)) == "Too many downloads of this file already exist in forge-downloads. Remove some and try again.");

    // Another file under the staged name, or another folder under the folder's, is not what was checked.
    assert(place(folder, staged, identity(folder.dir), ["b.zip"], code) is null && code == "CHANGED");
    rename(folder.dir, buildPath(home, "moved"));
    mkdirRecurse(folder.dir);
    assert(place(folder, staged, stagedId, ["b.zip"], code) is null && code == "CHANGED" && !exists(buildPath(folder.dir, "b.zip")));
    assert(collectExceptionMsg(placed(null, code)).startsWith("Your session home or its forge-downloads folder changed during the download"));
    write(buildPath(home, "plain"), "x");
    remove(staged);
    assert(place(downloadFolder(home), staged, stagedId, ["c.zip"], code) is null && code == "CHANGED");
}

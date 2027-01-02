/**
 * Files below a folder that somebody else may be changing.
 *
 * An agent names files in its home for the server to copy, and the server may read and write far more than the
 * agent. A name checked first and opened afterwards can lead elsewhere by then, through a link put in its way.
 * So on POSIX nothing here is checked by name: each folder is opened from the one that holds it, without
 * following a link, and what was opened is what is read or written. On Windows, where an agent has the
 * server's own access to the disk, the real names are compared, and no link is copied or copied into.
 */
module headcount.beneath;

import std.algorithm : any;
import std.path : buildPath, isRooted, pathSplitter;

public import headcount.realfile : NotBeneath, openReal;

private void refuseOutside(string path)
{
    if (!path.length || path.isRooted || path.pathSplitter.any!(part => part == "..")) throw new NotBeneath("Not a path within the folder: " ~ path);
}

/**
 * Copy a file, or a folder with all it holds, from below one folder to below another, and return the bytes
 * copied. Folders on the way to the copy are made. Links inside the folder copied are left out, and so is
 * whatever is neither a file nor a folder. Throws `NotBeneath` when a link stands in either path.
 */
long copyBeneath(string from, string source, string to, string dest)
{
    refuseOutside(source);
    refuseOutside(dest);
    version (Posix)
    {
        auto base = Held.folder(from), at = base.follow(source.dirOf);
        auto item = at.open(source.lastOf);
        auto into = Held.folder(to).follow(dest.dirOf, true);
        return copyHeld(item, into, dest.lastOf);
    }
    else
    {
        import std.file : copy, dirEntries, exists, FileException, getSize, isDir, isSymlink, mkdirRecurse, remove, SpanMode;
        import std.path : baseName, dirName;
        import headcount.agent.profile : canonical;
        import headcount.company.vault : within;

        static void inside(string root, string path)
        {
            const realRoot = canonical(root), real_ = canonical(path);
            if (!realRoot.length || !real_.length) throw new FileException(realRoot.length ? path : root, "The server may not read it.");
            if (!within(realRoot, real_)) throw new NotBeneath("A link leads out of the folder: " ~ path);
        }

        // A link on the way to the copy would lead it to another place, even if that is in the folder too.
        static void linkless(string root, string path)
        {
            foreach (part; path.pathSplitter)
            {
                root = buildPath(root, part);
                if (!root.exists) return;
                if (part != "." && root.isSymlink) throw new NotBeneath("A link stands in the way: " ~ root);
            }
        }

        // What an earlier copy left may be a link by now, a folder's junction too: a folder is never one, and a file is replaced, not written into.
        static long tree(string source, string dest)
        {
            if (source.isSymlink) return 0;
            const there = dest.exists;
            if (there && dest.isSymlink && (dest.isDir || source.isDir)) throw new NotBeneath("A link stands in the way: " ~ dest);
            if (!source.isDir)
            {
                if (there) remove(dest);
                copy(source, dest);
                return getSize(dest);
            }
            mkdirRecurse(dest);
            long bytes;
            foreach (entry; dirEntries(source, SpanMode.shallow, false)) bytes += tree(entry.name, buildPath(dest, entry.name.baseName));
            return bytes;
        }

        const a = buildPath(from, source), b = buildPath(to, dest);
        if (a.isSymlink) throw new NotBeneath("A link leads out of the folder: " ~ a);
        inside(from, a);
        linkless(to, dest.dirName);
        mkdirRecurse(b.dirName);
        return tree(a, b);
    }
}

/// Write a file below a folder, in folders made where they are missing. What had its name is replaced. Throws `NotBeneath` when a link stands in the way.
void writeBeneath(string folder, string path, const(char)[] text)
{
    refuseOutside(path);
    version (Posix)
    {
        auto into = Held.folder(folder).follow(path.dirOf, true);
        const name = path.lastOf;
        unlinkat(into.fd, name.toStringz, 0);
        auto file = Held.taken(openat(into.fd, name.toStringz, O_WRONLY | O_CREAT | O_EXCL | LINKLESS, octal!600), name);
        file.write(cast(const(ubyte)[]) text);
    }
    else
    {
        import std.file : mkdirRecurse, rmdirRecurse, tempDir, write;
        import std.uuid : randomUUID;

        const own = buildPath(tempDir, "headcount-" ~ randomUUID().toString);
        mkdirRecurse(own);
        scope (exit) rmdirRecurse(own);
        write(buildPath(own, "file"), text);
        copyBeneath(own, "file", folder, path);
    }
}

/// Remove a file below a folder, if it is there. Throws `NotBeneath` when a link stands in the way.
void removeBeneath(string folder, string path)
{
    refuseOutside(path);
    version (Posix)
    {
        import std.exception : ErrnoException;

        auto at = Held.folder(folder).follow(path.dirOf);
        if (unlinkat(at.fd, path.lastOf.toStringz, 0) && errno != ENOENT) throw new ErrnoException("Could not remove " ~ path);
    }
    else
    {
        import std.file : exists, remove;
        import std.path : dirName;
        import headcount.agent.profile : canonical;
        import headcount.company.vault : within;

        const file = buildPath(folder, path);
        if (!within(canonical(folder), canonical(file.dirName))) throw new NotBeneath("A link leads out of the folder: " ~ path);
        if (file.exists) remove(file);
    }
}

version (Posix)
{
    import core.stdc.errno : EEXIST, EINTR, ELOOP, ENOENT, ENOTDIR, errno;
    import core.sys.posix.fcntl;
    import core.sys.posix.sys.stat;
    import core.sys.posix.unistd : close, posixRead = read, posixWrite = write;
    import std.string : fromStringz, toStringz;

    private enum LINKLESS = O_NOFOLLOW | O_CLOEXEC;

    private string dirOf(string path)
    {
        import std.path : dirName;

        const dir = path.dirName;
        return dir == "." ? null : dir;
    }

    private string lastOf(string path)
    {
        import std.path : baseName;

        return path.baseName;
    }

    /// A file or folder held open.
    private struct Held
    {
        private int fd = -1;
        private stat_t seen;

        @disable this(this);

        ~this()
        {
            if (fd >= 0) close(fd);
        }

        static Held taken(int fd, string name)
        {
            import std.exception : ErrnoException;

            if (fd < 0)
            {
                if (errno == ELOOP || errno == ENOTDIR) throw new NotBeneath("A link stands in the way: " ~ name);
                throw new ErrnoException("Could not open " ~ name);
            }
            Held h;
            h.fd = fd;
            if (fstat(fd, &h.seen)) throw new ErrnoException("Could not look at " ~ name);
            return h;
        }

        /// The folder everything else is opened from. Its own name is trusted, and followed.
        static Held folder(string path) => taken(.open(path.toStringz, O_RDONLY | O_DIRECTORY | O_CLOEXEC), path);

        // Not to wait: a pipe with nobody at its other end would hold the server up.
        static Held open(int at, string name) => taken(openat(at, name.toStringz, O_RDONLY | O_NONBLOCK | LINKLESS), name);

        Held open(string name) => open(fd, name);

        bool isFile() const => S_ISREG(seen.st_mode);
        bool isFolder() const => S_ISDIR(seen.st_mode);

        /// The folder a path below this one leads to, made where it is missing if asked.
        Held follow(string path, bool make = false)
        {
            Held at = taken(openat(fd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC), path);
            foreach (part; path.pathSplitter)
            {
                if (part == ".") continue;
                if (make) mkdirat(at.fd, part.toStringz, octal!777);
                auto next = taken(openat(at.fd, part.toStringz, O_RDONLY | O_DIRECTORY | LINKLESS), part);
                swap(at, next);
            }
            return at;
        }

        private static void swap(ref Held a, ref Held b)
        {
            import std.algorithm : swap;

            swap(a.fd, b.fd);
            swap(a.seen, b.seen);
        }

        size_t read(ubyte[] into)
        {
            import std.exception : ErrnoException;

            for (;;)
            {
                const n = posixRead(fd, into.ptr, into.length);
                if (n >= 0) return n;
                if (errno != EINTR) throw new ErrnoException("Could not read a file");
            }
        }

        void write(const(ubyte)[] bytes)
        {
            import std.exception : ErrnoException;

            while (bytes.length)
            {
                const n = posixWrite(fd, bytes.ptr, bytes.length);
                if (n >= 0) bytes = bytes[n .. $];
                else if (errno != EINTR) throw new ErrnoException("Could not write a file");
            }
        }

        /// The names a folder holds.
        string[] names()
        {
            import core.sys.posix.dirent : closedir, DIR, dirent, readdir;
            import std.exception : ErrnoException;

            auto own = openat(fd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
            auto dir = own < 0 ? null : fdopendir(own);
            if (dir is null)
            {
                if (own >= 0) close(own);
                throw new ErrnoException("Could not list a folder");
            }
            scope (exit) closedir(dir);
            string[] all;
            while (auto entry = readdir(dir))
            {
                const name = entry.d_name.ptr.fromStringz.idup;
                if (name != "." && name != "..") all ~= name;
            }
            return all;
        }
    }

    // Not in every version of the runtime's bindings.
    private extern (C) nothrow @nogc
    {
        import core.sys.posix.dirent : DIR;

        DIR* fdopendir(int);
        int mkdirat(int, const char*, mode_t);
    }

    private long copyHeld(ref Held item, ref Held into, string name)
    {
        if (item.isFolder)
        {
            if (mkdirat(into.fd, name.toStringz, octal!777) && errno != EEXIST)
            {
                import std.exception : ErrnoException;

                throw new ErrnoException("Could not make the folder " ~ name);
            }
            auto dest = Held.taken(openat(into.fd, name.toStringz, O_RDONLY | O_DIRECTORY | LINKLESS), name);
            long bytes;
            foreach (inner; item.names)
            {
                stat_t s;
                if (fstatat(item.fd, inner.toStringz, &s, AT_SYMLINK_NOFOLLOW) || !(S_ISREG(s.st_mode) || S_ISDIR(s.st_mode))) continue;
                auto next = item.open(inner);
                if (next.isFile || next.isFolder) bytes += copyHeld(next, dest, inner);
            }
            return bytes;
        }
        if (!item.isFile) throw new NotBeneath("Neither a file nor a folder: " ~ name);
        // An earlier copy is replaced, never written into: its name may be another file's by now.
        unlinkat(into.fd, name.toStringz, 0);
        auto dest = Held.taken(openat(into.fd, name.toStringz, O_WRONLY | O_CREAT | O_EXCL | LINKLESS, item.seen.st_mode & octal!777), name);
        long bytes;
        ubyte[65_536] part = void;
        while (const n = item.read(part[]))
        {
            dest.write(part[0 .. n]);
            bytes += n;
        }
        return bytes;
    }

    private import std.conv : octal;
    private import core.sys.posix.unistd : unlinkat;
}

unittest
{
    import std.exception : assertThrown;
    import std.file : exists, mkdirRecurse, readText, rmdirRecurse, tempDir, write;

    import headcount.company.context : realPath;

    const root = realPath(tempDir).buildPath("headcount-beneath-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) rmdirRecurse(root);
    const home = buildPath(root, "home"), kept = buildPath(root, "kept");
    mkdirRecurse(buildPath(home, "report", "data"));
    mkdirRecurse(kept);
    write(buildPath(home, "report", "summary.md"), "Fast.");
    write(buildPath(home, "report", "data", "runs.csv"), "1,2,3\n");
    write(buildPath(root, "secret"), "Not theirs.");

    assert(copyBeneath(home, "report", kept, buildPath("1", "report")) == 11 && readText(buildPath(kept, "1", "report", "data", "runs.csv")) == "1,2,3\n");
    assert(copyBeneath(home, buildPath("report", "summary.md"), kept, "summary.md") == 5 && copyBeneath(home, buildPath("report", "summary.md"), kept, "summary.md") == 5);
    assertThrown!NotBeneath(copyBeneath(home, buildPath("..", "secret"), kept, "x"));
    assertThrown!NotBeneath(copyBeneath(home, buildPath(root, "secret"), kept, "x"));
    assertThrown!NotBeneath(copyBeneath(home, "report", kept, buildPath("..", "x")));
    assert(openReal(buildPath(root, "secret")).readln == "Not theirs.");
    writeBeneath(kept, buildPath("made", "here", "x.txt"), "One.");
    writeBeneath(kept, buildPath("made", "here", "x.txt"), "Two.");
    assert(readText(buildPath(kept, "made", "here", "x.txt")) == "Two.");
    assertThrown!NotBeneath(writeBeneath(kept, buildPath("..", "x"), "Three."));
    removeBeneath(kept, buildPath("made", "here", "x.txt"));
    removeBeneath(kept, buildPath("made", "here", "x.txt"));
    assert(!exists(buildPath(kept, "made", "here", "x.txt")));
    assertThrown!NotBeneath(removeBeneath(kept, buildPath("..", "secret")));

    version (Posix)
    {
        import std.file : symlink;

        // A link is no way out, whether it is what was named, on the way to it, or on the way to the copy.
        symlink(root, buildPath(home, "out"));
        symlink(buildPath(root, "secret"), buildPath(home, "report", "link"));
        assertThrown!NotBeneath(copyBeneath(home, "out", kept, "x"));
        assertThrown!NotBeneath(copyBeneath(home, buildPath("out", "secret"), kept, "x"));
        assertThrown!NotBeneath(copyBeneath(home, buildPath("report", "link"), kept, "x"));
        assertThrown!NotBeneath(copyBeneath(kept, "summary.md", home, buildPath("out", "secret")));
        assert(copyBeneath(home, "report", kept, "again") == 11 && !buildPath(kept, "again", "link").exists && readText(buildPath(root, "secret")) == "Not theirs.");
        // One put where the copy is to go is replaced, and not written through.
        assert(copyBeneath(kept, "summary.md", home, buildPath("report", "link")) == 5 && readText(buildPath(root, "secret")) == "Not theirs.");
        assertThrown!NotBeneath(openReal(buildPath(home, "out", "secret")));
        assertThrown!NotBeneath(writeBeneath(home, buildPath("out", "secret"), "Theirs."));
        assertThrown!NotBeneath(removeBeneath(home, buildPath("out", "secret")));
        symlink(buildPath(root, "secret"), buildPath(home, "left"));
        writeBeneath(home, "left", "Theirs.");
        assert(readText(buildPath(root, "secret")) == "Not theirs." && readText(buildPath(home, "left")) == "Theirs.");
    }
    else
    {
        import core.sys.windows.windows : CreateHardLinkW;
        import std.file : dirEntries, rmdir, SpanMode;
        import std.process : execute;
        import std.range : walkLength;
        import std.utf : toUTF16z;

        // A junction, which anyone may make, is no way out either: named, on the way, or anywhere below an earlier copy.
        const away = buildPath(root, "away"), out_ = buildPath(home, "out"), data = buildPath(kept, "1", "report", "data");
        mkdirRecurse(away);
        write(buildPath(away, "runs.csv"), "Not theirs.");
        void junction(string at) { assert(!execute(["cmd", "/c", "mklink", "/J", at, away]).status); }
        junction(out_);
        assertThrown!NotBeneath(copyBeneath(home, "out", kept, "x"));
        assertThrown!NotBeneath(copyBeneath(home, buildPath("out", "runs.csv"), kept, "x"));
        assertThrown!NotBeneath(copyBeneath(kept, "summary.md", home, buildPath("out", "x")));
        rmdir(out_);
        rmdirRecurse(data);
        junction(data);
        assertThrown!NotBeneath(copyBeneath(home, "report", kept, buildPath("1", "report")));
        assert(readText(buildPath(away, "runs.csv")) == "Not theirs." && dirEntries(away, SpanMode.shallow).walkLength == 1);
        rmdir(data);
        // Nor is one to another place in the same folder, which a copy would then change.
        const inner = buildPath(kept, "inner"), other = buildPath(kept, "other", "report");
        mkdirRecurse(other);
        write(buildPath(other, "summary.md"), "Another.");
        assert(!execute(["cmd", "/c", "mklink", "/J", inner, buildPath(kept, "other")]).status);
        assertThrown!NotBeneath(copyBeneath(home, "report", kept, buildPath("inner", "report")));
        assert(readText(buildPath(other, "summary.md")) == "Another." && dirEntries(other, SpanMode.shallow).walkLength == 1);
        rmdir(inner);
        // A file is replaced, and another name of it keeps what it held.
        mkdirRecurse(data);
        assert(CreateHardLinkW(buildPath(data, "runs.csv").toUTF16z, buildPath(away, "runs.csv").toUTF16z, null));
        assert(copyBeneath(home, "report", kept, buildPath("1", "report")) == 11);
        assert(readText(buildPath(data, "runs.csv")) == "1,2,3\n" && readText(buildPath(away, "runs.csv")) == "Not theirs.");
    }
}

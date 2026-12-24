/**
 * Opening a file that somebody else may have put a link in place of.
 *
 * A module of its own, which needs none of the server's others, so that any of them can use it.
 */
module headcount.realfile;

import std.stdio : File;

/// A path that cannot be taken: through a link, or out of its folder.
final class NotBeneath : Exception
{
    this(string msg) @safe pure nothrow
    {
        super(msg);
    }
}

/**
 * Open a file already known by its real name, to read it. Throws `NotBeneath` when that name has since come to
 * lead to another file, and when it is no ordinary file.
 */
File openReal(string path)
{
    version (Posix)
    {
        import core.stdc.errno : ELOOP, ENOTDIR, errno;
        import core.sys.posix.fcntl : O_CLOEXEC, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, open;
        import core.sys.posix.sys.stat : fstat, S_ISREG, stat_t;
        import core.sys.posix.unistd : close;
        import std.conv : to;
        import std.exception : ErrnoException;
        import std.file : readLink;
        import std.string : toStringz;

        // Not to wait: a pipe with nobody at its other end would hold the server up.
        const fd = open(path.toStringz, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
        if (fd < 0 && (errno == ELOOP || errno == ENOTDIR)) throw new NotBeneath("A link stands in the way: " ~ path);
        if (fd < 0) throw new ErrnoException("Could not open " ~ path);
        scope (failure) close(fd);
        stat_t seen;
        if (fstat(fd, &seen) || !S_ISREG(seen.st_mode) || readLink("/proc/self/fd/" ~ fd.to!string) != path) throw new NotBeneath("No longer the file it was: " ~ path);
        File file;
        file.fdopen(fd, "rb");
        return file;
    }
    else return File(path, "rb");
}

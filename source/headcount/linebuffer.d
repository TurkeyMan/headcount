/// Long text files read a stretch of whole lines at a time, through one buffer.
module headcount.linebuffer;

import std.stdio : File;

/**
 * Text that comes in pieces, handed on as whole lines.
 *
 * A session's transcript or record can be over a hundred megabytes, and several are read at once after a start. The
 * collector would keep room for all of it long after, so the buffer is this struct's own: it is freed when the struct
 * goes, and what was handed on is overwritten by what comes next.
 */
struct LineBuffer
{
    /// How much is gathered before it is handed on. A longer line is gathered whole.
    enum STRETCH = 1 << 20;

    private char* at;
    private size_t room, used;

    @disable this(this);

    ~this()
    {
        import core.stdc.stdlib : free;

        free(at);
    }

    /// Bytes held that were not handed on.
    size_t waiting() const => used;

    /// Room for more text at the end, which counts once it is `filled`.
    char[] space(size_t size)
    {
        import core.exception : onOutOfMemoryError;
        import core.stdc.stdlib : realloc;

        if (used + size > room)
        {
            const wanted = used + size > 2 * room ? used + size : 2 * room;
            auto more = cast(char*) realloc(at, wanted);
            if (more is null) onOutOfMemoryError();
            at = more;
            room = wanted;
        }
        return at[used .. used + size];
    }

    /// ditto
    void filled(size_t size)
    in (used + size <= room)
    {
        used += size;
    }

    void put(const(char)[] text)
    {
        space(text.length)[] = text[];
        filled(text.length);
    }

    /**
     * Hand on the whole lines held, once there is a stretch of them or when there is `noMore` to come. The text is only
     * there during the call: `take` keeps copies of what it keeps.
     */
    void handOn(scope void delegate(string lines) take, bool noMore = false)
    {
        import core.stdc.string : memmove;
        import std.string : lastIndexOf;

        if (used < STRETCH && !noMore) return;
        const end = at[0 .. used].lastIndexOf('\n') + 1;
        if (!end) return;
        take(cast(string) at[0 .. end]);
        memmove(at, at + end, used - end);
        used -= end;
    }
}

/**
 * Hand on the whole lines of a file between two places in it, a stretch at a time, until `take` returns false. Returns
 * where the last line handed on ends.
 */
ulong eachStretch(string path, ulong from, ulong to, scope bool delegate(string lines) take) => eachStretch(File(path, "rb"), from, to, take);

/// The same of a file that is open.
ulong eachStretch(File file, ulong from, ulong to, scope bool delegate(string lines) take)
{
    import std.algorithm : min;

    file.seek(from);
    LineBuffer buffer;
    bool more = true;
    void hand(string lines)
    {
        more = take(lines);
        if (more) from += lines.length;
    }

    for (auto left = to - from; left && more;)
    {
        const got = file.rawRead(buffer.space(cast(size_t) min(left, LineBuffer.STRETCH / 4))).length;
        if (!got) break;
        buffer.filled(got);
        left -= got;
        buffer.handOn(&hand);
    }
    if (more) buffer.handOn(&hand, true);
    return from;
}

unittest
{
    import std.array : replicate;
    import std.file : getSize, remove, tempDir, write;
    import std.path : buildPath;
    import std.uuid : randomUUID;

    LineBuffer buffer;
    string[] given;
    void take(string lines)
    {
        given ~= lines.idup;
    }

    buffer.handOn(&take, true);
    buffer.put("one\ntw");
    buffer.handOn(&take);
    assert(!given.length && buffer.waiting == 6);
    buffer.handOn(&take, true);
    buffer.put("o\n");
    buffer.handOn(&take, true);
    assert(given == ["one\n", "two\n"] && !buffer.waiting);

    const path = buildPath(tempDir, "headcount-lines-" ~ randomUUID().toString);
    scope (exit) remove(path);
    // Lines shorter and longer than a stretch, and one still being written.
    const text = "short\n".replicate(LineBuffer.STRETCH / 4) ~ "x".replicate(3 * LineBuffer.STRETCH) ~ "\nlast\n";
    write(path, text ~ "tor");
    string all;
    size_t times;
    bool gather(string lines)
    {
        times++;
        all ~= lines;
        return true;
    }

    assert(eachStretch(path, 0, getSize(path), &gather) == text.length && all == text && times >= 3);
    // From a place further on, up to another.
    all = null;
    assert(eachStretch(path, 6, 14, &gather) == 12 && all == "short\n");
    // One that has had enough is given no more, and what it turned down does not count as handed on.
    times = 0;
    assert(eachStretch(path, 0, getSize(path), (string lines) => ++times < 2) < text.length && times == 2);
}

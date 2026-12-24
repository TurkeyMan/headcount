/// Zstandard, as far as the session records need it: one frame in, one frame out, whole or a part at a time.
module headcount.zstd;

import std.exception : enforce;
import std.string : fromStringz;

private extern (C) nothrow @nogc
{
    struct ZSTD_CCtx;
    struct ZSTD_DCtx;

    struct ZSTD_inBuffer
    {
        const(void)* src;
        size_t size, pos;
    }

    struct ZSTD_outBuffer
    {
        void* dst;
        size_t size, pos;
    }

    ZSTD_CCtx* ZSTD_createCCtx();
    size_t ZSTD_freeCCtx(ZSTD_CCtx*);
    size_t ZSTD_CCtx_setParameter(ZSTD_CCtx*, int param, int value);
    size_t ZSTD_CCtx_setPledgedSrcSize(ZSTD_CCtx*, ulong size);
    size_t ZSTD_compressStream2(ZSTD_CCtx*, ZSTD_outBuffer* output, ZSTD_inBuffer* input, int directive);
    size_t ZSTD_CStreamOutSize();
    ZSTD_DCtx* ZSTD_createDCtx();
    size_t ZSTD_freeDCtx(ZSTD_DCtx*);
    size_t ZSTD_decompressStream(ZSTD_DCtx*, ZSTD_outBuffer* output, ZSTD_inBuffer* input);
    size_t ZSTD_DStreamOutSize();
    uint ZSTD_isError(size_t code);
    const(char)* ZSTD_getErrorName(size_t code);
}

/// The parameters of zstd's compression contexts that are set here, by their numbers in zstd.h.
private enum Parameter
{
    compressionLevel = 100,
    windowLog = 101,
    enableLongDistanceMatching = 160,
}

// What a call is to do with what it was given so far: go on, or end the frame.
private enum Directive
{
    go = 0,
    end = 2,
}

private size_t checked(size_t code, string doing)
{
    enforce(!ZSTD_isError(code), "zstd: " ~ doing ~ " failed: " ~ ZSTD_getErrorName(code).fromStringz.idup);
    return code;
}

/**
 * Compress data into one frame. Long-distance matching over a 128 MB window finds the repeats of a session
 * record, whose turns quote one another from far apart; `zstd -d` opens the result.
 */
ubyte[] compress(const(ubyte)[] data)
{
    import std.array : appender;

    auto packed = appender!(ubyte[]);
    pack(data.length, (scope put) { put(data); }, (const(ubyte)[] part) { packed ~= part; });
    return packed[];
}

/// The same for `length` bytes too many to hold at once: `feed` puts them a part at a time, and `take` gets the frame so. A part is overwritten by the next.
void pack(ulong length, scope void delegate(scope void delegate(const(ubyte)[] part) put) feed, scope void delegate(const(ubyte)[] part) take)
{
    auto context = ZSTD_createCCtx();
    enforce(context !is null, "zstd: out of memory");
    scope (exit) ZSTD_freeCCtx(context);
    checked(ZSTD_CCtx_setParameter(context, Parameter.compressionLevel, 6), "setting the level");
    checked(ZSTD_CCtx_setParameter(context, Parameter.enableLongDistanceMatching, 1), "setting long-distance matching");
    checked(ZSTD_CCtx_setParameter(context, Parameter.windowLog, 27), "setting the window");
    // Knowing it, the window need be no longer than the data.
    checked(ZSTD_CCtx_setPledgedSrcSize(context, length), "setting the length");
    auto chunk = new ubyte[ZSTD_CStreamOutSize()];
    void put(const(ubyte)[] part, Directive directive)
    {
        auto input = ZSTD_inBuffer(part.ptr, part.length, 0);
        for (bool done; !done;)
        {
            auto output = ZSTD_outBuffer(chunk.ptr, chunk.length, 0);
            const left = checked(ZSTD_compressStream2(context, &output, &input, directive), "compressing");
            if (output.pos) take(chunk[0 .. output.pos]);
            done = directive == Directive.end ? !left : input.pos == input.size;
        }
    }

    feed((part) { put(part, Directive.go); });
    put(null, Directive.end);
}

/// Thrown when data would decompress to more than the caller allowed.
class TooLarge : Exception
{
    this(string file = __FILE__, size_t line = __LINE__)
    {
        super("zstd: the data decompresses to more than was allowed", file, line);
    }
}

/// Decompress frames laid end to end. Data that stops inside a frame is refused, and so, with `TooLarge`, is data that comes to more than `limit` bytes.
ubyte[] decompress(const(ubyte)[] packed, size_t limit = size_t.max)
{
    import std.array : appender;

    auto data = appender!(ubyte[]);
    unpack(packed, (const(ubyte)[] part) {
        data ~= part;
        if (data[].length > limit) throw new TooLarge;
    });
    return data[];
}

/// The same a part at a time, for data too long to hold all at once. A part is overwritten by the next.
void unpack(const(ubyte)[] packed, scope void delegate(const(ubyte)[] part) take)
{
    unpack({
        const all = packed;
        packed = null;
        return all;
    }, take);
}

/// The same of a file.
void unpackFile(string path, scope void delegate(const(ubyte)[] part) take)
{
    import std.stdio : File;

    auto file = File(path, "rb");
    auto chunk = new ubyte[1 << 17];
    unpack({ return cast(const(ubyte)[]) file.rawRead(chunk); }, take);
}

// The same of data that `more` hands over until it has none.
private void unpack(scope const(ubyte)[] delegate() more, scope void delegate(const(ubyte)[] part) take)
{
    auto context = ZSTD_createDCtx();
    enforce(context !is null, "zstd: out of memory");
    scope (exit) ZSTD_freeDCtx(context);
    auto chunk = new ubyte[ZSTD_DStreamOutSize()];
    size_t left;
    for (const(ubyte)[] packed = more(); packed.length; packed = more())
    {
        auto input = ZSTD_inBuffer(packed.ptr, packed.length, 0);
        // A full chunk may leave more to flush with no input left to read.
        for (bool full; input.pos < input.size || full;)
        {
            auto output = ZSTD_outBuffer(chunk.ptr, chunk.length, 0);
            left = checked(ZSTD_decompressStream(context, &output, &input), "decompressing");
            full = output.pos == output.size;
            if (output.pos) take(chunk[0 .. output.pos]);
        }
    }
    enforce(left == 0, "zstd: the data ends inside a frame");
}

unittest
{
    import std.base64 : Base64;
    import std.exception : collectException;
    import std.range : repeat;
    import std.array : join;
    import std.string : representation;

    // What Node's zlib wrote with the same settings reads back here.
    enum line = `{"seq":1,"at":"2026-12-21T10:00:00.000Z","src":"harness","e":{"type":"segment"}}` ~ "\n";
    const fromNode = Base64.decode("KLUv/SDzdQIA0oQQGJCnLQZ0CQlFFQTLR+LIRdOQ3GYormcFOMRap6MEge65Fg5plevkXT3IDM4DaCcDzKywtDsOC14x0PA8mcnlBt1VAgD/UIGKWi4P");
    assert(cast(string) decompress(fromNode) == line ~ line ~ line);
    assert(decompress(fromNode, 3 * line.length).length == 3 * line.length && collectException!TooLarge(decompress(fromNode, 3 * line.length - 1)) !is null);

    // Round trips, small, empty and larger than one output chunk; two frames read as one text.
    const big = line.repeat(20_000).join.representation;
    assert(decompress(compress(big)) == big && compress(big).length < big.length / 50);
    assert(decompress(compress(null)).length == 0 && decompress(null).length == 0);
    assert(cast(string) decompress(compress(line.representation) ~ compress("x".representation)) == line ~ "x");
    assert(collectException(decompress(compress(big)[0 .. $ - 5])) !is null && collectException(decompress("not zstd".representation)) !is null);
}

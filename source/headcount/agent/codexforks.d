/**
 * The history a Codex thread begins with when it was forked from another.
 *
 * Codex does not copy a fork's history into its file. The file's first entry names where the history ends in
 * another file: the thread or the generation of a thread it was forked from, how many bytes of that file count,
 * and the number of the last entry among them. That file may begin the same way, and so on back. A long thread
 * is kept as generations: its first file is named `rollout-<time>-<thread>.jsonl`, each later one
 * `rollout-<time>-<thread>_<generation>.jsonl`, and the older ones are compressed to `.jsonl.zst`.
 */
module headcount.agent.codexforks;

import std.algorithm : canFind, endsWith, filter, map, sort, startsWith;
import std.array : array;
import std.conv : to;
import std.file : dirEntries, exists, getSize, isFile, read, SpanMode;
import std.path : absolutePath, baseName, buildNormalizedPath, buildPath, dirSeparator;
import std.regex : ctRegex, matchFirst;
import std.string : indexOf, lineSplitter, strip;

import headcount.rawjson : jsonLines, Raw;

/// Why a fork's history could not be read. What it says is fit to show whoever asked for the session.
final class ForkHistoryError : Exception
{
    this(string msg) @safe pure nothrow
    {
        super(msg);
    }
}

/// An earlier thread, as far as a later one's history reaches into it.
struct Earlier
{
    string nid;
    string at; /// when it began, where its file says
    string[] entries; /// whole entries, oldest first
}

private enum INVALID = "Invalid Codex fork history boundary.", MISMATCH = "Codex fork source does not match its history boundary.";

private bool threadName(string id) => !id.matchFirst(ctRegex!`^[A-Za-z0-9_-]{1,180}$`).empty;

// A file of the profile's own rollouts, by its real place.
private string rolloutPath(string profile, string file)
{
    const path = buildNormalizedPath(absolutePath(file)), root = buildNormalizedPath(absolutePath(profile));
    if (!["sessions", "archived_sessions"].canFind!(dir => path.startsWith(buildPath(root, dir) ~ dirSeparator)))
        throw new ForkHistoryError("Codex fork source is outside the account rollouts.");
    return path;
}

// What a rollout file holds, read once however often it is asked for.
private struct Files
{
    private string[string] held;

    string text(string path, bool compressed)
    {
        if (auto had = path in held) return *had;
        string all;
        if (!compressed) all = cast(string) read(path);
        else
        {
            import headcount.zstd : decompress;

            try all = cast(string) decompress(cast(const(ubyte)[]) read(path));
            catch (Exception) throw new ForkHistoryError("Codex fork history could not be decompressed.");
        }
        return held[path] = all;
    }
}

private Raw entry(string line)
{
    auto e = Raw.parse(line.strip);
    if (!e.isObject || !e["type"].isString) throw new ForkHistoryError("Codex fork history contains an invalid rollout entry.");
    return e;
}

private Raw header(string text)
{
    foreach (line; text.jsonLines)
        if (line.strip.length) return entry(line);
    return Raw.init;
}

private struct Generation
{
    string path, thread;
    bool compressed;
}

// The file a history link names: the thread itself for a first generation, the suffix for a later one. Every file's
// first entry carries its thread, so a file is taken only when that agrees with its name.
private Generation generation(string profile, string link, ref Files files)
{
    foreach (sub; ["sessions", "archived_sessions"])
    {
        const dir = buildPath(profile, sub);
        if (!dir.exists) continue;
        static struct Candidate
        {
            string path, stem;
            bool compressed;
        }

        Candidate[] candidates;
        foreach (f; dirEntries(dir, SpanMode.depth))
        {
            if (!f.isFile) continue;
            const name = baseName(f.name), compressed = name.endsWith(".jsonl.zst");
            if (!name.startsWith("rollout-") || !(compressed || name.endsWith(".jsonl"))) continue;
            const stem = name[0 .. $ - (compressed ? ".jsonl.zst".length : ".jsonl".length)];
            if (stem.endsWith("-" ~ link) || stem.endsWith("_" ~ link)) candidates ~= Candidate(f.name, stem, compressed);
        }
        candidates.sort!((a, b) => a.compressed != b.compressed ? !a.compressed : a.path < b.path);
        foreach (c; candidates)
        {
            const path = rolloutPath(profile, c.path);
            auto first = header(files.text(path, c.compressed));
            const thread = first["type"].str == "session_meta" ? first["payload"]["id"].str : null;
            if (!threadName(thread)) continue;
            if (thread == link ? c.stem.endsWith("-" ~ link) && !c.stem.canFind("-" ~ thread ~ "_") : c.stem.endsWith("-" ~ thread ~ "_" ~ link))
                return Generation(path, thread, c.compressed);
        }
    }
    return Generation.init;
}

/**
 * The earlier threads whose history the thread `nid`, written in `file`, begins with: oldest first, each as far
 * as the next one's history reaches into it. The generations of one thread are one. None when the thread was not
 * forked. Throws `ForkHistoryError` when the history it names cannot be read exactly as named.
 */
Earlier[] codexAncestors(string profile, string file, string nid)
{
    import std.datetime.systime : SysTime;
    import std.datetime.timezone : UTC;
    import headcount.db : timestamp;

    if (!file.length || !file.exists) return null;
    Files files;
    auto first = header(files.text(file, false));
    if (first["type"].str != "session_meta" || !linked(first)) return null;
    if (first["payload"]["id"].str != nid) throw new ForkHistoryError("Codex fork rollout does not match the new thread.");
    rolloutPath(profile, file);

    Earlier[] found; // newest first while the links are followed
    bool[string] links = [nid: true], threads = [nid: true];
    while (linked(first))
    {
        const base = first["payload"]["history_base"];
        const link = base["thread_id"].str;
        long ordinal, cutoff;
        try
        {
            ordinal = base["end_ordinal_exclusive"].text.to!long;
            cutoff = base["end_byte_offset"].text.to!long;
        }
        catch (Exception) throw new ForkHistoryError(INVALID);
        if (first["payload"]["history_mode"].str != "paginated" || !threadName(link) || link in links || ordinal <= 0 || cutoff <= 0) throw new ForkHistoryError(INVALID);
        links[link] = true;
        const from = generation(profile, link, files);
        if (!from.path.length) throw new ForkHistoryError("Codex fork source rollout is unavailable.");
        const text = files.text(from.path, from.compressed);
        if (cutoff > text.length) throw new ForkHistoryError("Codex fork history is truncated.");
        const prefix = text[0 .. cast(size_t) cutoff];
        if (prefix[$ - 1] != '\n') throw new ForkHistoryError("Codex fork history ends inside a rollout entry.");
        string[] entries;
        Raw last;
        foreach (line; prefix.jsonLines)
        {
            if (!line.strip.length) continue;
            last = entry(line);
            entries ~= line.strip.idup;
        }
        first = entries.length ? entry(entries[0]) : Raw.init;
        if (first["type"].str != "session_meta" || first["payload"]["id"].str != from.thread) throw new ForkHistoryError(MISMATCH);
        long lastOrdinal = -1;
        try lastOrdinal = last["ordinal"].text.to!long;
        catch (Exception) {}
        if (lastOrdinal != ordinal - 1) throw new ForkHistoryError(MISMATCH);

        if (found.length && found[$ - 1].nid == from.thread) found[$ - 1].entries = entries ~ found[$ - 1].entries;
        else
        {
            // A thread's generations link to each other directly. Coming back to a thread after another is not a history Codex writes.
            if (from.thread in threads) throw new ForkHistoryError(INVALID);
            threads[from.thread] = true;
            found ~= Earlier(from.thread, null, entries);
        }
        const began = first["payload"]["timestamp"].str;
        try if (began.length) found[$ - 1].at = SysTime.fromISOExtString(began).toUTC.timestamp;
        catch (Exception) {}
    }
    import std.algorithm : reverse;

    found.reverse();
    return found;
}

private bool linked(Raw first)
{
    import headcount.rawjson : Kind;

    const base = first["payload"]["history_base"];
    return base.kind != Kind.none && base.kind != Kind.null_;
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : mkdirRecurse, rmdirRecurse, tempDir, write;
    import headcount.zstd : compress;

    const profile = buildPath(tempDir, "headcount-codexforks-test");
    if (exists(profile)) rmdirRecurse(profile);
    scope (exit) rmdirRecurse(profile);
    const day = buildPath(profile, "sessions", "2026", "12", "20"), old = buildPath(profile, "archived_sessions");
    mkdirRecurse(day);
    mkdirRecurse(old);

    static string meta(string id, string base = null, string at = "2026-12-20T03:00:00.000Z") =>
        `{"type":"session_meta","ordinal":0,"payload":{"id":"` ~ id ~ `","timestamp":"` ~ at ~ `"` ~ (base.length ? `,"history_mode":"paginated","history_base":` ~ base : "") ~ "}}\n";
    static string said(int ordinal, string text) =>
        `{"type":"response_item","ordinal":` ~ ordinal.to!string ~ `,"payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"` ~ text ~ `"}]}}` ~ "\n";
    static string base(string link, long ordinal, size_t bytes) => `{"thread_id":"` ~ link ~ `","end_ordinal_exclusive":` ~ ordinal.to!string ~ `,"end_byte_offset":` ~ bytes.to!string ~ "}";

    // A thread with two generations, the older one compressed; a thread forked from its second generation; a fork of that.
    const rootOne = meta("root", null, "2026-12-19T01:00:00Z") ~ said(1, "one") ~ said(2, "two");
    const rootOneKept = meta("root", null, "2026-12-19T01:00:00Z") ~ said(1, "one");
    write(buildPath(old, "rollout-2026-12-19T01-00-00-root.jsonl.zst"), compress(cast(const(ubyte)[]) rootOne));
    const rootTwo = meta("root", base("root", 2, rootOneKept.length)) ~ said(1, "three") ~ said(2, "later");
    const rootTwoKept = meta("root", base("root", 2, rootOneKept.length)) ~ said(1, "three");
    write(buildPath(day, "rollout-2026-12-20T02-00-00-root_g2.jsonl"), rootTwo);
    const mid = meta("mid", base("g2", 2, rootTwoKept.length)) ~ said(1, "four") ~ said(2, "not taken");
    const midKept = meta("mid", base("g2", 2, rootTwoKept.length)) ~ said(1, "four");
    write(buildPath(day, "rollout-2026-12-20T03-00-00-mid.jsonl"), mid);
    const leaf = buildPath(day, "rollout-2026-12-20T04-00-00-leaf.jsonl");
    write(leaf, meta("leaf", base("mid", 2, midKept.length)) ~ said(1, "five"));

    auto earlier = codexAncestors(profile, leaf, "leaf");
    assert(earlier.length == 2 && earlier[0].nid == "root" && earlier[0].at == "2026-12-19T01:00:00.000Z" && earlier[0].entries.length == 4 && earlier[1].nid == "mid" && earlier[1].entries.length == 2);
    assert(earlier[0].entries[1].canFind(`"one"`) && earlier[0].entries[3].canFind(`"three"`) && earlier[1].entries[1].canFind(`"four"`) && !earlier[1].entries.canFind!(e => e.canFind("not taken")));
    // A thread that was not forked has none; one named wrongly is refused.
    assert(!codexAncestors(profile, buildPath(old, "nothing.jsonl"), "x").length);
    const plain = buildPath(day, "rollout-2026-12-20T05-00-00-plain.jsonl");
    write(plain, meta("plain") ~ said(1, "alone"));
    assert(!codexAncestors(profile, plain, "plain").length);
    assert(collectExceptionMsg(codexAncestors(profile, leaf, "other")) == "Codex fork rollout does not match the new thread.");

    // What the link names must be there, whole, and end where it says.
    void forked(string id, string link, long ordinal, size_t bytes)
    {
        write(buildPath(day, "rollout-2026-12-20T06-00-00-" ~ id ~ ".jsonl"), meta(id, base(link, ordinal, bytes)));
    }

    string why(string id) => collectExceptionMsg(codexAncestors(profile, buildPath(day, "rollout-2026-12-20T06-00-00-" ~ id ~ ".jsonl"), id));
    forked("a", "gone", 2, 10);
    assert(why("a") == "Codex fork source rollout is unavailable.");
    forked("b", "mid", 2, mid.length + 1);
    assert(why("b") == "Codex fork history is truncated.");
    forked("c", "mid", 2, midKept.length - 3);
    assert(why("c") == "Codex fork history ends inside a rollout entry.");
    forked("d", "mid", 3, midKept.length);
    assert(why("d") == MISMATCH);
    forked("e", "e", 2, 10);
    assert(why("e") == INVALID);
    forked("f", "mid", 0, midKept.length);
    assert(why("f") == INVALID);
}

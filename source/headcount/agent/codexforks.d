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

import std.algorithm : canFind, endsWith, equal, filter, map, sort, startsWith;
import std.array : array, join;
import std.conv : to;
import std.file : dirEntries, exists, SpanMode;
import std.path : absolutePath, baseName, buildNormalizedPath, buildPath, dirSeparator;
import std.regex : ctRegex, matchFirst;
import std.string : indexOf, lineSplitter, strip;

import headcount.agent.sandbox : openKept;
import headcount.rawjson : jsonLines, Raw;
import headcount.realfile : NotBeneath;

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
    string[] files; /// what they were read from, oldest first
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
        static const(ubyte)[] read(string path)
        {
            try
            {
                auto file = openKept(path);
                auto bytes = new ubyte[cast(size_t) file.size];
                return bytes.length ? file.rawRead(bytes) : bytes;
            }
            catch (NotBeneath) throw new ForkHistoryError("Codex fork history is not in a file of its own.");
        }

        if (auto had = path in held) return *had;
        string all;
        if (!compressed) all = cast(string) read(path);
        else
        {
            import headcount.zstd : decompress;

            const packed = read(path);
            try all = cast(string) decompress(packed);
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

// A file by its name, without what it ends in.
private struct Rollout
{
    string path, stem;
    bool compressed;

    // None for a file that is no rollout.
    static Rollout of(string path)
    {
        const name = baseName(path), compressed = name.endsWith(".jsonl.zst");
        if (!name.startsWith("rollout-") || !compressed && !name.endsWith(".jsonl")) return Rollout.init;
        return Rollout(path, name[0 .. $ - (compressed ? ".jsonl.zst".length : ".jsonl".length)], compressed);
    }
}

// The rollouts in one folder of a profile. A link to another folder is not followed.
private Rollout[] rollouts(string dir)
{
    Rollout[] found;
    if (!dir.exists) return found;
    foreach (f; dirEntries(dir, SpanMode.depth, false))
    {
        if (!f.isSymlink && !f.isFile) continue;
        const r = Rollout.of(f.name);
        if (r.path.length) found ~= r;
    }
    return found;
}

// The rollouts of both folders of a profile, those that are put away last.
private Rollout[] allRollouts(string profile) => ["sessions", "archived_sessions"].map!(sub => rollouts(buildPath(profile, sub))).join;

// A thread's own generations in a profile, the newest last: a name begins with when its file was begun.
private Rollout[] generations(string profile, string thread)
{
    auto own = allRollouts(profile).filter!(r => r.stem.endsWith("-" ~ thread) || r.stem.canFind("-" ~ thread ~ "_")).array;
    own.sort!((a, b) => a.stem < b.stem);
    return own;
}

// The file a history link names: the thread itself for a first generation, the suffix for a later one. Every file's
// first entry carries its thread, so a file is taken only when that agrees with its name.
private Generation generation(string profile, string link, ref Files files)
{
    foreach (sub; ["sessions", "archived_sessions"])
    {
        auto candidates = rollouts(buildPath(profile, sub)).filter!(c => c.stem.endsWith("-" ~ link) || c.stem.endsWith("_" ~ link)).array;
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
 * The files a thread is resumed from: those of the threads it was forked from, then its own generations, the newest
 * last. None when the profile does not have it. Throws as `codexAncestors` does.
 */
string[] codexFiles(string profile, string thread)
{
    auto own = generations(profile, thread);
    if (!own.length) return null;
    string[] all;
    foreach (e; codexAncestors(profile, own[0].path, thread)) all ~= e.files;
    return all ~ own.map!(r => r.path).array;
}

/**
 * Copy the files a thread is resumed from into another profile, each that is not there whole, and those it builds on first.
 * Codex only adds to these files, and may compress one: so one there is a part when this one goes on from where it ends, and
 * a compressed one also when it cannot be read. Any other has what the thread did since, and stays as it is, wherever it is
 * kept there. Answers whether anything was copied. Throws as `codexFiles` does, also when the thread's history cannot be
 * read there afterwards or isn't the one it has here, and `NotBeneath` when a link stands in the way.
 */
bool codexCarry(string from, string to, string thread)
{
    import std.file : mkdirRecurse;
    import std.path : relativePath;
    import headcount.beneath : copyBeneath, removeBeneath;

    enum PACKED = ".zst";
    Files files;
    bool copied;
    foreach (file; codexFiles(from, thread))
    {
        const text = files.text(file, file.endsWith(PACKED)), name = file.relativePath(from);
        const stem = Rollout.of(file).stem;
        bool whole;
        string[] parts;
        foreach (r; allRollouts(to).filter!(r => r.stem == stem))
        {
            string has;
            try has = Files().text(r.path, r.compressed);
            catch (ForkHistoryError) {}
            if (has.length >= text.length || text[0 .. has.length] != has) whole = true;
            else parts ~= r.path.relativePath(to);
        }
        if (!whole)
        {
            mkdirRecurse(to);
            copyBeneath(from, name, to, name);
            copied = true;
        }
        // A part beside the whole could be taken for it.
        foreach (part; parts)
            if (whole || part != name) removeBeneath(to, part);
    }

    // What was kept there may not hold what a file copied beside it builds on. Nothing is lost by that, but the thread cannot go on there.
    auto there = generations(to, thread);
    if (there.length)
    {
        const last = there[$ - 1];
        auto has = history(to, last.path, thread, true);
        foreach (r; generations(from, thread))
            if (r.stem == last.stem && !has.map!(e => e.entries).equal(history(from, r.path, thread, true).map!(e => e.entries))) throw new ForkHistoryError(MISMATCH);
    }
    return copied;
}

/**
 * The earlier threads whose history the thread `nid`, written in `file`, begins with: oldest first, each as far
 * as the next one's history reaches into it. The generations of one thread are one. None when the thread was not
 * forked. Throws `ForkHistoryError` when the history it names cannot be read exactly as named.
 */
Earlier[] codexAncestors(string profile, string file, string nid) => history(profile, file, nid, false);

// The same. With `own`, `file` may be a later generation of the thread, and the ones before it are given as well.
private Earlier[] history(string profile, string file, string nid, bool own)
{
    import std.datetime.systime : SysTime;
    import std.datetime.timezone : UTC;
    import headcount.db : timestamp;

    if (!file.length || !file.exists) return null;
    Files files;
    auto first = header(files.text(file, file.endsWith(".zst")));
    if (first["type"].str != "session_meta" || !linked(first)) return null;
    if (first["payload"]["id"].str != nid) throw new ForkHistoryError("Codex fork rollout does not match the new thread.");
    rolloutPath(profile, file);

    Earlier[] found; // newest first while the links are followed
    bool[string] links = own ? null : [nid: true], threads = [nid: true];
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

        if (found.length && found[$ - 1].nid == from.thread) {
            found[$ - 1].entries = entries ~ found[$ - 1].entries;
            found[$ - 1].files = from.path ~ found[$ - 1].files;
        }
        else
        {
            // A thread's generations link to each other directly. Coming back to a thread after another is not a history Codex writes.
            if (from.thread in threads && !(own && !found.length && from.thread == nid)) throw new ForkHistoryError(INVALID);
            threads[from.thread] = true;
            found ~= Earlier(from.thread, null, entries, [from.path]);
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
    assert(codexFiles(profile, "leaf").map!baseName.array == ["rollout-2026-12-19T01-00-00-root.jsonl.zst", "rollout-2026-12-20T02-00-00-root_g2.jsonl", "rollout-2026-12-20T03-00-00-mid.jsonl", "rollout-2026-12-20T04-00-00-leaf.jsonl"]);
    assert(codexFiles(profile, "root").map!baseName.array == ["rollout-2026-12-19T01-00-00-root.jsonl.zst", "rollout-2026-12-20T02-00-00-root_g2.jsonl"] && !codexFiles(profile, "nobody").length);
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

    // Carried to another profile, a thread has there all it builds on. Each file is looked at by itself, however whole the last one is.
    {
        import std.file : readText, remove;

        const to = buildPath(profile, "other"), its = buildPath(to, "sessions", "2026", "12", "20");
        const first = buildPath(to, "archived_sessions", "rollout-2026-12-19T01-00-00-root.jsonl.zst"), second = buildPath(its, "rollout-2026-12-20T02-00-00-root_g2.jsonl"),
            third = buildPath(its, "rollout-2026-12-20T03-00-00-mid.jsonl"), last = buildPath(its, leaf.baseName);
        bool complete() => codexAncestors(to, last, "leaf").length == 2 && codexFiles(to, "leaf").length == 4;
        assert(codexCarry(profile, to, "leaf") && complete && !codexCarry(profile, to, "leaf"));
        foreach (file; [first, second, third])
        {
            remove(file);
            assert(codexCarry(profile, to, "leaf") && complete, file);
        }
        write(second, rootTwo[0 .. 20]);
        assert(codexCarry(profile, to, "leaf") && readText(second) == rootTwo);
        // One that is compressed there counts when it is whole, and is replaced when it is not. So is a part beside a whole one.
        const packed = compress(cast(const(ubyte)[]) rootTwo), unpacked = first[0 .. $ - 4];
        remove(second);
        write(second ~ ".zst", packed);
        assert(!codexCarry(profile, to, "leaf") && !second.exists && complete);
        write(second, rootTwo[0 .. 20]);
        assert(!codexCarry(profile, to, "leaf") && !second.exists && complete);
        write(second ~ ".zst", packed[0 .. $ - 5]);
        assert(codexCarry(profile, to, "leaf") && readText(second) == rootTwo && !exists(second ~ ".zst") && complete);
        remove(first);
        write(unpacked, rootOne[0 .. 20]);
        assert(codexCarry(profile, to, "leaf") && first.exists && !unpacked.exists && complete);
        // What the thread did there since is kept, also while what it builds on is put back.
        foreach (since; [readText(leaf) ~ said(2, "since"), meta("leaf", base("mid", 2, midKept.length)) ~ said(1, "6")])
        {
            write(last, since);
            remove(third);
            assert(codexCarry(profile, to, "leaf") && readText(last) == since && complete);
        }
        // So is an earlier thread's that went another way there. One that ends before the history the later thread needs of it, or holds
        // another, is said to, each time; one that only differs after that will do.
        string refused(string thread) => collectExceptionMsg(codexCarry(profile, to, thread));
        foreach (c; [[meta("mid", base("g2", 2, rootTwoKept.length)) ~ said(1, "4"), "Codex fork history is truncated."],
            [meta("mid", base("g2", 2, rootTwoKept.length)) ~ said(1, "FOUR") ~ said(2, "since"), MISMATCH], [midKept ~ said(2, "since"), ""]])
        {
            write(third, c[0]);
            remove(last);
            foreach (i; 0 .. 2) assert(refused("leaf") == c[1] && readText(third) == c[0] && readText(last) == readText(leaf), c[0]);
        }
        // The same within one thread, whose later generation builds on the one before.
        remove(first);
        foreach (c; [[meta("root", null, "2026-12-19T01:00:00Z") ~ said(1, "1"), "Codex fork history is truncated."],
            [meta("root", null, "2026-12-19T01:00:00Z") ~ said(1, "ONE"), MISMATCH], [rootOneKept ~ said(2, "since"), ""]])
        {
            write(unpacked, c[0]);
            remove(second);
            foreach (i; 0 .. 2) assert(refused("root") == c[1] && readText(unpacked) == c[0] && readText(second) == rootTwo, c[0]);
        }
        // One that its client put away there is not copied beside it again.
        const away = buildPath(to, "archived_sessions", leaf.baseName);
        write(away, readText(leaf) ~ said(2, "since"));
        remove(last);
        assert(!codexCarry(profile, to, "leaf") && !last.exists && away.exists);
    }

    // In a profile that is a session's own, which the agent can write, no link is read, nor anything but a file, wherever in the history it stands.
    version (linux)
    {
        import core.sys.posix.sys.stat : mkfifo;
        import std.file : copy, remove, symlink;
        import std.string : toStringz;
        import headcount.agent.sandbox : ownFolder;

        const own = ownFolder(buildPath(profile, "home"), "codex"), there = buildPath(own, "sessions"), aside = buildPath(own, "archived_sessions");
        mkdirRecurse(there);
        mkdirRecurse(aside);
        const packed = buildPath(aside, "rollout-2026-12-19T01-00-00-root.jsonl.zst"), second = buildPath(there, "rollout-2026-12-20T02-00-00-root_g2.jsonl"),
            last = buildPath(there, "rollout-2026-12-20T04-00-00-leaf.jsonl");
        copy(buildPath(old, packed.baseName), packed);
        copy(buildPath(day, second.baseName), second);
        copy(buildPath(day, "rollout-2026-12-20T03-00-00-mid.jsonl"), buildPath(there, "rollout-2026-12-20T03-00-00-mid.jsonl"));
        copy(leaf, last);
        assert(codexAncestors(own, last, "leaf").length == 2 && codexFiles(own, "leaf").length == 4);
        foreach (file, outside; [packed: buildPath(old, packed.baseName), second: buildPath(day, second.baseName), last: leaf])
        {
            enum REFUSED = "Codex fork history is not in a file of its own.";
            remove(file);
            symlink(outside, file);
            assert(collectExceptionMsg(codexAncestors(own, last, "leaf")) == REFUSED, file);
            assert(collectExceptionMsg(codexFiles(own, "leaf")) == REFUSED, file);
            remove(file);
            assert(!mkfifo(file.toStringz, 384)); // 0600
            // Not waited for: one that nobody writes to would hold the server up.
            assert(collectExceptionMsg(codexAncestors(own, last, "leaf")) == (file == last ? REFUSED : "Codex fork source rollout is unavailable."), file);
            remove(file);
            copy(outside, file);
        }
        // Nor is a folder looked through that a link leads to.
        remove(second);
        symlink(day, buildPath(there, "elsewhere"));
        assert(collectExceptionMsg(codexAncestors(own, last, "leaf")) == "Codex fork source rollout is unavailable.");
    }
}

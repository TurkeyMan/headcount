/**
 * The record of every agent session: the server's own durable copy of what each session's backend wrote.
 *
 * A record is `records/S-<n>.jsonl`, one line per entry:
 *   {"seq":…,"at":…,"src":"claude"|"codex"|"gemini"|"harness","nid":…,"sub":…,"e":…}
 * `e` is the backend's entry exactly as it was handed over, or for "harness" a marker of the host's own. `nid`
 * is the backend's own session; a session that moved to another model or account has several, and each run of
 * lines with one `nid` is a segment. A record left untouched is compressed into `S-<n>.jsonl.zst` by the host's
 * sweep; lines written after that start a new plain part beside it.
 *
 * Entries pass through untouched: they are read in place (`headcount.rawjson`) and written back as they came.
 */
module headcount.records;

import core.sync.mutex : Mutex;
import core.time : Duration, msecs;
import std.algorithm : canFind, filter, map, max, startsWith;
import std.array : array, join;
import std.conv : to;
import std.file : append, exists, getSize, mkdirRecurse, read, readText, remove, rename, write;
import std.path : buildPath;

import headcount.agent : AgentBackend, agentBackends, RecordLine, Turnlet;
import headcount.rawjson : quoted, Raw;
import headcount.zstd : compress, decompress;
import std.typecons : Nullable;

/// A record untouched this long is compressed by the host's sweep.
enum RECORD_DORMANT = 6.hours;

private import core.time : hours;

/// An entry to add to a record.
struct Entry
{
    string src; /// the backend's ID, or "harness"
    string nid, sub;
    string e; /// the entry, as JSON
}

/// One of the backend sessions a record ran as.
struct Segment
{
    string src, nid;
    size_t lines;
}

/// The lines of a record's text, whole ones only. A line torn by a crash is skipped, as is one already read: a sweep interrupted after writing the archive leaves lines in both parts.
RecordLine[] parseRecord(string text)
{
    RecordLine[] lines;
    long last;
    parseInto(lines, last, text);
    return lines;
}

// Add the lines of more of a record's text to those already read. `last` is the last line number read.
private void parseInto(ref RecordLine[] lines, ref long last, string text)
{
    import std.string : lineSplitter, strip;

    foreach (raw; text.lineSplitter)
    {
        const trimmed = raw.strip;
        if (!trimmed.length) continue;
        const l = Raw.parse(trimmed);
        if (!l.isObject) continue;
        const seq = l["seq"].integer;
        if (seq <= last) continue;
        last = seq;
        lines ~= RecordLine(seq, l["at"].str, l["src"].str, l["nid"].str, l["sub"].str, l["inherited"].truthy, l["e"], trimmed);
    }
}

/// A backend session a record ran as, with the account it ran under.
struct Ran
{
    string runtime, nid;
    Nullable!string account; /// the account's name; null is the machine's own sign-in
}

/// What a record proves of where its backend sessions ran.
struct Provenance
{
    Ran[] proven; /// each backend session with an account the host's own markers name for it
    Ran[] unproven; /// those seen only in entries, with nothing saying which account they ran under
}

/**
 * Every backend session a record ran as, with its account: earlier ones too, across changes of backend and
 * account. Only the host's own markers count. A "segment" marker is written when a backend really starts a
 * session, so it falls within the stretch of the record whose account it ran under; a "switch" marker ends
 * that stretch and names the account it had; the session's present ID runs under its present account.
 * Entries prove nothing of where a file was written, since a translated switch adds the new session's
 * entries before its marker. A session resumed across a move of account is given under both.
 */
Provenance provenance(const RecordLine[] lines, string runtime, string nid, Nullable!string account)
{
    Provenance all;
    bool[string] known;
    string[] seenOrder;
    string[string] seen;
    Ran[] stretch;
    void close(Nullable!string under)
    {
        foreach (s; stretch)
        {
            const k = s.runtime ~ "\0" ~ s.nid ~ "\0" ~ under.get("");
            if (k in known) continue;
            known[k] = true;
            all.proven ~= Ran(s.runtime, s.nid, under);
        }
        stretch = null;
    }

    foreach (l; lines)
    {
        if (l.src != "harness")
        {
            if (l.nid.length && l.nid !in seen)
            {
                seen[l.nid] = l.src;
                seenOrder ~= l.nid;
            }
            continue;
        }
        const type = l.e["type"].str;
        if (type == "segment" && l.e["nid"].str.length) stretch ~= Ran(l.e["runtime"].str("claude"), l.e["nid"].str);
        else if (type == "switch")
        {
            const from = l.e["from"];
            if (from["nid"].str.length) stretch ~= Ran(from["runtime"].str("claude"), from["nid"].str);
            close(from["account"].isString ? Nullable!string(from["account"].str) : Nullable!string.init);
        }
    }
    if (nid.length) stretch ~= Ran(runtime.length ? runtime : "claude", nid);
    close(account);
    foreach (id; seenOrder)
    {
        bool proven;
        foreach (p; all.proven) proven |= p.nid == id;
        if (!proven) all.unproven ~= Ran(seen[id], id);
    }
    return all;
}

unittest
{
    RecordLine marker(string e) => RecordLine(0, "", "harness", null, null, false, Raw.parse(e));
    // Two sessions under the first account, a switch away from it, then the present session under the present account.
    auto p = provenance([
        marker(`{"type":"segment","runtime":"claude","nid":"a"}`),
        RecordLine(0, "", "claude", "a"), RecordLine(0, "", "codex", "stray"),
        marker(`{"type":"switch","from":{"runtime":"claude","nid":"b","account":"work"}}`),
        RecordLine(0, "", "codex", "c"),
    ], "codex", "c", Nullable!string.init);
    assert(p.proven == [Ran("claude", "a", Nullable!string("work")), Ran("claude", "b", Nullable!string("work")), Ran("codex", "c")]);
    assert(p.unproven == [Ran("codex", "stray")]);
    assert(provenance(null, null, null, Nullable!string.init) == Provenance.init);
}

/// The backend sessions a record ran as, in the order each first appears.
Segment[] segments(const RecordLine[] lines)
{
    Segment[] found;
    foreach (l; lines)
    {
        if (l.src == "harness" || !l.nid.length || l.sub.length) continue;
        bool known;
        foreach (ref s; found)
            if (s.nid == l.nid)
            {
                s.lines++;
                known = true;
                break;
            }
        if (!known) found ~= Segment(l.src, l.nid, 1);
    }
    return found;
}

/// What can be seen of one segment's lines: its backend reads them.
Turnlet[] visible(const RecordLine[] segment, bool seeded = true, bool whole = false)
{
    auto own = segment.filter!(l => !l.sub.length && l.src != "harness").array;
    if (!own.length) return null;
    foreach (b; agentBackends)
        if (b.id == own[0].src) return b.visible(own, seeded, whole);
    return null;
}

/// The whole visible history of a record, segment after segment. History seeded into a later segment appears once, where it ran.
Turnlet[] fullHistory(const RecordLine[] lines)
{
    Turnlet[] all;
    foreach (s; segments(lines)) all ~= visible(lines.filter!(l => l.nid == s.nid).array, false, true);
    return all;
}

/// Set by a server that has other threads to read on: runs `Records.warm` on one while the caller waits without holding its own.
__gshared void function(Records, long) elsewhere;

final class Records
{
    immutable string dir;

    // What is known of each record without reading it again.
    private static struct Known
    {
        long seq; // the last line's
        bool[string] keyed; // the entries held that their backend can tell apart, by session, part and key
        size_t[string] counted; // how many of the others are held, by session and part
    }

    private Known[long] cache;

    // A record as it was last read. A record only grows at its end, so reading it again is reading what was added.
    private static struct Loaded
    {
        ulong packed, plain; // the sizes of the two parts when read; of the plain part, up to its last whole line
        long packedAt; // when the compressed part was written
        RecordLine[] lines;
        long last;
        Turnlet[] history; // of all of it, once asked for
        size_t historyOf; // how many lines that history is of
        bool hasHistory;
        Duration showing; // how long it took to work that history out
        size_t[string] anew; // by backend session, the last line its visible history begins anew at (`AgentBackend.startsAnew`)
        size_t anewOf; // how many lines were looked at for those
        bool[string] origins; // what each line can be found by, where its backend says (`AgentBackend.lineOrigin`)
        size_t originsOf; // how many lines those are of
        AgentBackend.Landable[] landable; // the entries a text may be found as, where its backend does not name them (`AgentBackend.landable`)
        long[string][string] counted; // what each backend counted while giving those
        ulong used; // a larger number is a later use
    }

    private Loaded[long] loaded;
    // Held wherever what is read of the records is looked at or changed: `warm` runs on other threads.
    private Mutex lock;
    private ulong uses;
    /// How many lines have been read from the files, over all records: what tells a record read again from one read on.
    ulong parsed;
    /// How many records are kept as read. A long one is tens of megabytes.
    enum KEPT = 6;

    this(string dir)
    {
        this.dir = dir;
        lock = new Mutex;
    }

    string path(long session) const => buildPath(dir, "S-" ~ session.to!string ~ ".jsonl");
    string compressedPath(long session) const => path(session) ~ ".zst";

    /// The record's text: the compressed part, if it was swept, then the plain part written since.
    string text(long session) const
    {
        string all;
        void add(string part)
        {
            all ~= part;
            if (part.length && part[$ - 1] != '\n') all ~= '\n';
        }

        if (compressedPath(session).exists) add(cast(string) decompress(cast(const(ubyte)[]) read(compressedPath(session))));
        if (path(session).exists) add(cast(string) read(path(session)));
        return all;
    }

    RecordLine[] lines(long session) const => (cast() this).load(session).lines;

    /*
     * Reading a record is in three steps, so that the long one can be done on another thread without keeping
     * this object from the server's: what there is to read is seen and what was read is kept under the lock;
     * the reading between them touches only the files.
     */

    // What a reading starts from.
    private static struct From
    {
        bool anew; // nothing read before is kept
        ulong packed, plain, size; // the compressed part's size; how far the plain part was read, and its size now
        long packedAt, last;
    }

    private static struct Got
    {
        RecordLine[] lines;
        long last;
        ulong plain;
    }

    // What there is to read of a record that is not held. False when it is held as it stands.
    private bool unread(long session, out From from)
    {
        import std.file : timeLastModified;

        const packedPath = compressedPath(session), plainPath = path(session);
        from.packed = packedPath.exists ? packedPath.getSize : 0;
        from.size = plainPath.exists ? plainPath.getSize : 0;
        from.packedAt = from.packed ? packedPath.timeLastModified.stdTime : 0;
        auto l = session in loaded;
        from.anew = l is null || l.packed != from.packed || l.packedAt != from.packedAt || from.size < l.plain;
        if (!from.anew)
        {
            from.plain = l.plain;
            from.last = l.last;
        }
        return from.anew || from.size > from.plain;
    }

    private Got readMore(long session, From from) const
    {
        import std.stdio : File;
        import std.string : lastIndexOf;

        auto got = Got(null, from.last, from.plain);
        if (from.anew && from.packed) parseInto(got.lines, got.last, cast(string) decompress(cast(const(ubyte)[]) read(compressedPath(session))));
        if (from.size > from.plain)
        {
            auto file = File(path(session), "rb");
            file.seek(from.plain);
            auto added = new char[cast(size_t)(from.size - from.plain)];
            auto text = cast(string) file.rawRead(added);
            // A line still being written is left for the next reading.
            const whole = text.lastIndexOf('\n') + 1;
            parseInto(got.lines, got.last, text[0 .. whole]);
            got.plain += whole;
        }
        return got;
    }

    // Keep what was read, unless the record was read further meanwhile.
    private void keep(long session, From from, Got got)
    {
        auto l = session in loaded;
        if (from.anew)
        {
            if (l is null && loaded.length >= KEPT)
            {
                long oldest;
                ulong least = ulong.max;
                foreach (id, ref kept; loaded)
                    if (kept.used < least)
                    {
                        least = kept.used;
                        oldest = id;
                    }
                loaded.remove(oldest);
            }
            loaded[session] = Loaded(from.packed, 0, from.packedAt);
            l = session in loaded;
        }
        else if (l is null || l.packed != from.packed || l.packedAt != from.packedAt || l.plain != from.plain) return;
        l.lines ~= got.lines;
        l.last = got.last;
        l.plain = got.plain;
        parsed += got.lines.length;
    }

    // The record as it stands, read from where the last reading ended when it has only grown since.
    private Loaded* load(long session)
    {
        synchronized (lock)
        {
            From from;
            if (unread(session, from)) keep(session, from, readMore(session, from));
            auto l = session in loaded;
            l.used = ++uses;
            return l;
        }
    }

    /**
     * Read a record, and what is asked of it most, so that asking afterwards is short. This may be called on any
     * thread: the files are read without the lock, and so without keeping the server's thread from this object.
     */
    void warm(long session)
    {
        From from;
        bool some;
        synchronized (lock) some = unread(session, from);
        if (some)
        {
            auto got = readMore(session, from);
            synchronized (lock) keep(session, from, got);
        }
        // The history is worked out without the lock too, from the lines as they stand; lines are only ever added.
        const(RecordLine)[] lines;
        size_t[string] anew;
        size_t anewOf;
        synchronized (lock)
        {
            auto l = load(session);
            if (!l.hasHistory || l.historyOf != l.lines.length)
            {
                lines = l.lines;
                anew = l.anew.dup;
                anewOf = l.anewOf;
            }
        }
        if (lines.length)
        {
            auto shown = show(lines, anew, anewOf);
            synchronized (lock)
                if (auto l = session in loaded)
                    if (l.lines.length >= lines.length && l.lines.ptr[0 .. lines.length] is lines && l.historyOf <= lines.length) take(*l, shown);
        }
        // A stretch at a time, so that whoever wants the lock meanwhile waits for one stretch only.
        for (bool more = true; more;)
            synchronized (lock) more = indexOrigins(*load(session), 1000);
    }

    // The history of lines, with where each segment's begins.
    private static struct Shown
    {
        Turnlet[] history;
        size_t[string] anew;
        size_t of;
        Duration took;
    }

    private static Shown show(const RecordLine[] lines, size_t[string] anew, size_t anewOf)
    {
        import core.time : MonoTime;

        const began = MonoTime.currTime;
        // Each segment is read from where what can be seen of it last began anew: looked for in the new lines only.
        foreach (i, line; lines[anewOf .. $])
        {
            if (line.src == "harness" || !line.nid.length) continue;
            foreach (b; agentBackends)
                if (b.id == line.src && b.startsAnew(line)) anew[line.nid] = anewOf + i;
        }
        Turnlet[] all;
        foreach (s; segments(lines)) all ~= visible(lines[anew.get(s.nid, 0) .. $].filter!(x => x.nid == s.nid).array, false, true);
        return Shown(all, anew, lines.length, MonoTime.currTime - began);
    }

    private static void take(ref Loaded l, Shown shown)
    {
        l.history = shown.history;
        l.anew = shown.anew;
        l.historyOf = l.anewOf = shown.of;
        l.showing = shown.took;
        l.hasHistory = true;
    }

    // Look at up to `most` more lines for what each can be found by. Returns whether any are left.
    private static bool indexOrigins(ref Loaded l, size_t most = size_t.max)
    {
        import headcount.agent : agentBackend;

        for (; l.originsOf < l.lines.length; l.originsOf++)
        {
            if (!most--) return true;
            auto backend = agentBackend(l.lines[l.originsOf].src);
            if (backend is null) continue;
            const origin = backend.lineOrigin(l.lines[l.originsOf]);
            if (origin.length) l.origins[origin] = true;
            AgentBackend.Landable one;
            if (backend.id !in l.counted) l.counted[backend.id] = null;
            if (backend.landable(l.lines[l.originsOf], l.counted[backend.id], one)) l.landable ~= one;
        }
        return false;
    }

    /// How much of a record may be unread before reading it is worth another thread.
    enum AHEAD_BYTES = 256 * 1024;
    /// How long working out its history must have taken last time for that to be.
    enum AHEAD_SHOWING = 10.msecs;

    /**
     * Before asking for a record's history on the server's thread: have it read on another where that is long,
     * while the caller waits without holding the thread. Without `elsewhere`, nothing is done and the asking reads.
     */
    void ahead(long session)
    {
        if (elsewhere is null) return;
        bool much;
        synchronized (lock)
        {
            From from;
            const some = unread(session, from);
            auto l = session in loaded;
            much = (some && (from.anew || from.size - from.plain > AHEAD_BYTES))
                || (l !is null && (!l.hasHistory || (l.showing >= AHEAD_SHOWING && (some || l.historyOf != l.lines.length))));
        }
        if (much) elsewhere(this, session);
    }

    /// A record's history with what reading it cost.
    static struct Read
    {
        Turnlet[] entries;
        size_t bytes; /// on disk and decompressed together
    }

    /// A record's whole history, read only if the reading stays within a budget of bytes. Null when it would not.
    Nullable!Read within(long session, size_t budget) const
    {
        import headcount.zstd : TooLarge;

        const packed = compressedPath(session).exists ? cast(const(ubyte)[]) read(compressedPath(session)) : null;
        const plain = path(session).exists ? cast(string) read(path(session)) : null;
        if (packed.length + plain.length > budget) return Nullable!Read.init;
        const room = budget - packed.length - plain.length;
        if (packed.length && !room) return Nullable!Read.init;
        string archived;
        try archived = cast(string) decompress(packed, room);
        catch (TooLarge) return Nullable!Read.init;
        return Nullable!Read(Read(fullHistory(parseRecord(archived ~ "\n" ~ plain)), archived.length + plain.length + packed.length));
    }

    /// The size of a record on disk, compressed or not.
    ulong size(long session) const
    {
        ulong bytes;
        foreach (p; [path(session), compressedPath(session)])
            if (p.exists) bytes += p.getSize;
        return bytes;
    }

    /// Forget what is cached of a record that was rewritten outside this object, or of all of them.
    void forget(long session = 0)
    {
        synchronized (lock)
        {
            if (session)
            {
                cache.remove(session);
                loaded.remove(session);
            }
            else
            {
                cache = null;
                loaded = null;
            }
        }
    }

    private Known* known(long session)
    {
        if (auto k = session in cache) return k;
        Known k;
        foreach (l; lines(session))
        {
            k.seq = max(k.seq, l.seq);
            if (!l.nid.length) continue;
            const key = entryKey(l.src, l.e.text);
            if (key.length) k.keyed[l.nid ~ "/" ~ l.sub ~ "/" ~ key] = true;
            else if (!l.inherited) k.counted[l.nid ~ "/" ~ l.sub]++;
        }
        cache[session] = k;
        return session in cache;
    }

    // ── writing ──

    /// Add entries to the end of a record.
    void add(long session, const Entry[] entries)
    {
        import std.datetime.systime : Clock;
        import std.datetime.timezone : UTC;
        import headcount.db : timestamp;

        if (!entries.length) return;
        mkdirRecurse(dir);
        auto k = known(session);
        const at = Clock.currTime(UTC()).timestamp;
        string text;
        foreach (e; entries)
            text ~= `{"seq":` ~ (++k.seq).to!string ~ `,"at":` ~ quoted(at) ~ `,"src":` ~ quoted(e.src) ~ (e.nid.length ? `,"nid":` ~ quoted(e.nid) : "")
                ~ (e.sub.length ? `,"sub":` ~ quoted(e.sub) : "") ~ `,"e":` ~ e.e ~ "}\n";
        append(path(session), text);
    }

    /// A marker of the host's own in a record: a segment starting, a switch, a handover.
    void mark(long session, string marker)
    {
        add(session, [Entry("harness", null, null, marker)]);
    }

    private static string entryKey(string src, string entry)
    {
        import headcount.agent : agentBackend;

        auto backend = agentBackend(src);
        return backend is null ? null : backend.entryKey(entry);
    }

    /**
     * Add entries of a backend session, or of something that ran beside it. An entry its backend can tell from
     * every other is kept once however often it is handed over. Returns how many were new.
     */
    size_t addEntries(long session, string src, string nid, const string[] entries, string sub = null)
    {
        auto k = known(session);
        Entry[] fresh;
        foreach (e; entries)
        {
            const key = entryKey(src, e);
            if (key.length)
            {
                const full = nid ~ "/" ~ sub ~ "/" ~ key;
                if (full in k.keyed) continue;
                k.keyed[full] = true;
            }
            else k.counted[nid ~ "/" ~ sub]++;
            fresh ~= Entry(src, nid, sub, e);
        }
        add(session, fresh);
        return fresh.length;
    }

    /**
     * Take in what a backend's client wrote of a session, adding only what the record lacks: entries not yet
     * held where they can be told apart, and otherwise those beyond the number held. Returns how many were new.
     */
    size_t capture(long session, const AgentBackend backend, string nid, string file, AgentBackend.Mark[string]* read = null)
    {
        import std.algorithm : min;

        size_t added;
        // With `read`, only what the client wrote since the last taking is looked at.
        foreach (part; read is null ? backend.captured(file) : backend.capturedSince(file, *read))
        {
            const(string)[] entries = part.entries;
            if (entries.length && backend.entryKey(entries[0]) is null)
                {
                const held = known(session).counted.get(nid ~ "/" ~ part.sub, 0);
                if (held < part.first)
                {
                    // The record lacks some of what was read before: the whole is looked at again.
                    *read = null;
                    return added + capture(session, backend, nid, file, read);
                }
                entries = entries[min(held - part.first, $) .. $];
            }
            added += addEntries(session, backend.id, nid, entries, part.sub);
        }
        return added;
    }

    /// The Claude entries of one backend session, or of one of its subagents, as they were handed over.
    string[] claudeEntries(long session, string nid, string sub = null) const
    {
        return lines(session).filter!(l => l.src == "claude" && l.nid == nid && l.sub == sub).map!(l => l.e.text).array;
    }

    /// Add entries of an Antigravity session as the host saw them. `seeded` marks history copied in from an earlier session.
    size_t addGemini(long session, string nid, const Turnlet[] entries, bool seeded = false)
    {
        return addEntries(session, "gemini", nid, entries.map!(t => seeded ? t.json[0 .. $ - 1] ~ `,"seeded":true}` : t.json).array);
    }

    /// Whether a record holds anything of a backend session yet.
    bool hasSegment(long session, string nid)
    {
        auto k = known(session);
        return k.keyed.byKey.canFind!(key => key.startsWith(nid ~ "/")) || k.counted.byKey.canFind!(key => key.startsWith(nid ~ "/"));
    }

    // ── reading ──

    /// What can be seen of one backend session of a record.
    Turnlet[] history(long session, string nid, bool seeded = true, bool ancestors = false) const
    {
        return visible(ancestors ? lineage(session, nid) : lines(session).filter!(l => l.nid == nid).array, seeded);
    }

    /// The marker that names the sessions whose records hold the history a session taken in began with.
    enum ANCESTORS = "codex_import_ancestors";

    /// Note, in a record, the earlier sessions that hold the start of a backend session's history, oldest first.
    void markAncestors(long session, string nid, const Segment[] earlier, const long[] sessions)
    {
        string list;
        foreach (i, e; earlier) list ~= (i ? "," : "") ~ `{"id":` ~ sessions[i].to!string ~ `,"nid":` ~ quoted(e.nid) ~ "}";
        mark(session, `{"type":"` ~ ANCESTORS ~ `","nid":` ~ quoted(nid) ~ `,"sessions":[` ~ list ~ "]}");
    }

    /**
     * The lines of one backend session of a record, after those of the earlier sessions its history began in
     * where it was taken in with them. Together they are what its model was given, in order.
     */
    RecordLine[] lineage(long session, string nid) const
    {
        auto own = lines(session);
        RecordLine[] all;
        foreach (l; own)
        {
            if (l.src != "harness" || l.e["type"].str != ANCESTORS || l.e["nid"].str != nid) continue;
            foreach (earlier; l.e["sessions"].elements)
            {
                long id;
                try id = earlier["id"].text.to!long;
                catch (Exception) continue;
                const from = earlier["nid"].str;
                all ~= lines(id).filter!(x => x.nid == from).array;
            }
            break;
        }
        return all ~ own.filter!(l => l.nid == nid).array;
    }

    /// What can be seen of the whole record.
    Turnlet[] history(long session) const
    {
        synchronized (cast() lock) return (cast() this).historyHeld(session);
    }

    private Turnlet[] historyHeld(long session)
    {
        auto l = load(session);
        if (!l.hasHistory || l.historyOf != l.lines.length)
            take(*l, show(l.lines, l.anew, l.anewOf));
        return l.history;
    }

    // ── where a delivery stands ──

    /// How many entries of a backend session's own the record holds, where its backend's transcript only grows.
    long held(long session, string nid) => cast(long) known(session).counted.get(nid ~ "/", 0);

    /// The record's last line.
    long seq(long session) => known(session).seq;

    /// A text a backend took in, and where its backend said it would stand (`AgentBackend.placed`).
    static struct Delivery
    {
        long id;
        string place;
    }

    /// Where a delivered text stands in the record as it is read: the number of its entry, counted from 1.
    static struct Landing
    {
        long entry; /// 0 when it is not among the entries shown
        bool compacted; /// it is in the record, before a compaction that the entries shown start after
    }

    /**
     * Where each delivery's text stands among the entries `history` gives. One that has no entry yet was taken by
     * the backend and is not saved. Deliveries are matched in the order they were sent, so equal texts pair off
     * one to one; several notices sent as one text share its place.
     */
    Landing[long] landings(long session, const Delivery[] deliveries) const
    {
        synchronized (cast() lock) return (cast() this).landingsHeld(session, deliveries);
    }

    private Landing[long] landingsHeld(long session, const Delivery[] deliveries)
    {
        import std.algorithm : sort;
        import headcount.agent : agentBackend;
        import headcount.rawjson : Raw;

        Landing[long] found;
        if (!deliveries.length) return found;
        // One reading for the entries and for the lines they came from.
        auto l = load(session);
        indexOrigins(*l);
        const origins = l.origins;
        const landable = l.landable;
        long[string] at;
        foreach (i, t; history(session))
            if (t.origin.length && t.origin !in at) at[t.origin] = i + 1;

        static struct Sent
        {
            long id, line;
            Raw place;
        }

        Sent[] sent;
        foreach (d; deliveries)
        {
            auto place = Raw.parse(d.place);
            long line;
            try line = place["line"].exists ? place["line"].text.to!long : 0;
            catch (Exception) {}
            sent ~= Sent(d.id, line, place);
        }
        sent.sort!((a, b) => a.line != b.line ? a.line < b.line : a.id < b.id);
        bool[string] taken;
        Landing[string] done;
        foreach (s; sent)
        {
            const runtime = s.place["runtime"].str;
            const delivery = runtime ~ ":" ~ (s.place["uuid"].exists ? s.place["uuid"].str : s.place["d"].str);
            if (auto same = delivery in done)
            {
                found[s.id] = *same;
                continue;
            }
            Landing landing;
            auto backend = agentBackend(runtime);
            // Looked up among the origins where the backend names its entries; read for among the lines where it does not.
            const origin = backend is null ? null : backend.namesEntries ? backend.landingAmong(origins, s.place) : backend.landingOf(landable, s.place, taken);
            if (origin.length)
            {
                taken[origin] = true;
                if (auto entry = origin in at) landing.entry = *entry;
                else landing.compacted = true;
            }
            done[delivery] = landing;
            found[s.id] = landing;
        }
        return found;
    }

    // ── the sweep ──

    /**
     * Compress a record: all of it so far becomes one zstd frame, written beside and renamed into place, and
     * the plain part is removed. Lines added later start a new plain part, folded in by the next sweep. A
     * reader between the rename and the removal sees some lines twice and drops them by number. Returns the
     * bytes before and after; nothing when there is no plain part.
     */
    bool compressRecord(long session, out ulong before, out ulong after)
    {
        const plain = path(session), packed = compressedPath(session);
        if (!plain.exists) return false;
        before = size(session);
        // The lines as stored, not written out again.
        const frame = compress(cast(const(ubyte)[])(lines(session).map!(l => l.raw).join("\n") ~ "\n"));
        write(packed ~ ".tmp", frame);
        rename(packed ~ ".tmp", packed);
        remove(plain);
        after = frame.length;
        return true;
    }

    /// The records whose plain part has not been touched for a while: the sweep's candidates. One being imported is left alone.
    long[] dormant(Duration untouched = RECORD_DORMANT) const
    {
        import std.datetime.systime : Clock;
        import std.file : dirEntries, SpanMode, timeLastModified;
        import std.path : baseName;
        import std.regex : ctRegex, matchFirst;

        if (!dir.exists) return null;
        const cutoff = Clock.currTime - untouched;
        long[] found;
        foreach (entry; dirEntries(dir, SpanMode.shallow))
        {
            auto m = entry.name.baseName.matchFirst(ctRegex!`^S-(\d+)\.jsonl$`);
            if (m.empty) continue;
            const id = m[1].to!long;
            if (!importMarker(id).exists && entry.name.timeLastModified < cutoff) found ~= id;
        }
        return found;
    }

    // ── records being imported ──

    private string importMarker(long session) const => buildPath(dir, ".imports", "S-" ~ session.to!string);

    /**
     * Note that a record is about to be written for a session whose database row is not committed yet. The note
     * is made before any of the record, survives the process, and names the backend session, so that what a
     * rolled-back import left behind can be told from a retry that owns the same session number.
     */
    void beginImport(long session, string nid)
    {
        import std.exception : enforce;

        mkdirRecurse(buildPath(dir, ".imports"));
        enforce(!importMarker(session).exists, "S-" ~ session.to!string ~ " is already being imported");
        write(importMarker(session), nid);
    }

    /// Remove the record of an import that was never committed, with its note.
    void discardImport(long session)
    {
        if (!importMarker(session).exists) return;
        foreach (p; [path(session), compressedPath(session)])
            if (p.exists) remove(p);
        forget(session);
        remove(importMarker(session));
    }

    /// An import ended: committed, its note is removed; otherwise its record is.
    void finishImport(long session, string nid, bool committed)
    {
        if (!importMarker(session).exists || readText(importMarker(session)) != nid) return;
        if (committed) remove(importMarker(session));
        else discardImport(session);
    }

    /// At start: an import whose session exists was committed; any other was cut short, and its record goes.
    void recoverImports(scope bool delegate(long session) hasSession)
    {
        import std.file : dirEntries, SpanMode;
        import std.path : baseName;
        import std.regex : ctRegex, matchFirst;

        const notes = buildPath(dir, ".imports");
        if (!notes.exists) return;
        foreach (name; dirEntries(notes, SpanMode.shallow).map!(e => e.name.baseName).array)
        {
            auto m = name.matchFirst(ctRegex!`^S-(\d+)$`);
            if (m.empty) continue;
            const id = m[1].to!long;
            if (hasSession(id)) remove(importMarker(id));
            else discardImport(id);
        }
    }
}

unittest
{
    import std.file : rmdirRecurse, tempDir;
    import headcount.agent.record : Page, page, seedText;
    import headcount.agent.codex : Codex;

    // A record with a segment of each backend, read as the Node server reads it.
    enum fixture = import("record.jsonl");
    const expected = Raw.parse(import("record.expected.json"));
    const lines = parseRecord(fixture);
    assert(lines.length == 35 && lines[0].src == "harness" && lines[1].nid == "c-1" && lines[10].sub == "subagents/a1");
    assert(segments(lines) == [Segment("claude", "c-1", 11), Segment("codex", "x-1", 15), Segment("gemini", "g-1", 6)]);
    const full = fullHistory(lines);
    const wanted = expected["full"].array;
    assert(full.length == wanted.length);
    foreach (i, t; full) assert(t.json == wanted[i].text, t.json ~ "\n" ~ wanted[i].text);

    void same(const Page got, Raw want)
    {
        assert(got.total == want["total"].integer);
        const texts = want["lines"].array;
        assert(got.lines.length == texts.length);
        foreach (i, line; got.lines) assert(line == texts[i].str, line);
    }

    same(page(full), expected["render"]);
    same(page(full, 0, 2, "STORE"), expected["renderFind"]);
    same(page(full, 13, 3, null, 12), expected["renderNarrow"]);
    assert(seedText(full, 1, "carried over") == expected["seed"].str && seedText(full, 1, "carried over", 120) == expected["seedSmall"].str);

    // On disk: appended, read back, compressed, appended to again.
    const dir = buildPath(tempDir, "headcount-records-test");
    if (dir.exists) rmdirRecurse(dir);
    scope (exit) rmdirRecurse(dir);
    auto records = new Records(dir);
    assert(!records.lines(1).length && !records.size(1) && !records.hasSegment(1, "c-1"));
    records.mark(1, `{"type":"segment","runtime":"claude"}`);
    const user = `{"type":"user","uuid":"u1","message":{"role":"user","content":"Write the store"}}`, title = `{"type":"summary","summary":"x"}`;
    assert(records.addEntries(1, "claude", "c-1", [user, title]) == 2 && records.addEntries(1, "claude", "c-1", [user, title]) == 0);
    assert(records.addEntries(1, "claude", "c-1", [`{"type":"assistant","uuid":"s1","message":{"content":[{"type":"text","text":"sub"}]}}`], "subagents/a1") == 1);
    records.addGemini(1, "g-1", [Turnlet.said("user", "old")], true);
    records.addGemini(1, "g-1", [Turnlet.said("assistant", "Done")]);
    assert(records.hasSegment(1, "c-1") && records.hasSegment(1, "g-1") && !records.hasSegment(1, "x-1"));
    auto stored = records.lines(1);
    assert(stored.length == 6 && stored[5].seq == 6 && stored[1].raw.startsWith(`{"seq":2,"at":"`) && stored[1].raw[38 .. $] == `Z","src":"claude","nid":"c-1","e":` ~ user ~ "}", stored[1].raw);
    assert(stored[3].raw.canFind(`"sub":"subagents/a1","e":{"type":"assistant"`));
    assert(records.claudeEntries(1, "c-1") == [user, title] && records.claudeEntries(1, "c-1", "subagents/a1").length == 1);
    assert(records.history(1) == [Turnlet.said("user", "Write the store"), Turnlet.said("assistant", "Done")]);
    assert(records.history(1, "g-1") == [Turnlet.said("user", "old"), Turnlet.said("assistant", "Done")] && records.history(1, "g-1", false).length == 1);

    ulong before, after;
    assert(records.compressRecord(1, before, after) && !records.path(1).exists && records.compressedPath(1).exists && after == records.size(1) && before > 0);
    // A reading within a budget counts the archive, what it unpacks to and the plain part; one that would exceed it is not made.
    const whole = records.within(1, size_t.max).get;
    assert(whole.entries == records.history(1) && whole.bytes > after && records.within(1, whole.bytes).get.bytes == whole.bytes && records.within(1, whole.bytes - 1).isNull
        && records.within(1, 0).isNull && records.within(99, 0).get == Records.Read.init);
    assert(!records.compressRecord(1, before, after));
    records.forget();
    assert(records.addEntries(1, "claude", "c-1", [user]) == 0);
    records.addGemini(1, "g-1", [Turnlet.call("q", "read", "{}")]);
    stored = records.lines(1);
    assert(stored.length == 7 && stored[6].seq == 7 && records.path(1).exists);
    // A sweep cut short after writing the archive leaves the plain part too: its lines are read once.
    append(records.path(1), stored[2].raw ~ "\n");
    assert(records.lines(1).length == 7);
    assert(!records.dormant().length && records.dormant(Duration.zero - 1.hours) == [1]);

    // An import cut short leaves no record behind; one that was committed keeps it.
    records.beginImport(2, "n-2");
    records.mark(2, `{"type":"segment"}`);
    records.beginImport(3, "n-3");
    records.mark(3, `{"type":"segment"}`);
    assert(!records.dormant(Duration.zero - 1.hours).canFind(2L));
    records.finishImport(2, "other", false);
    assert(records.path(2).exists);
    records.recoverImports(id => id == 3);
    assert(!records.path(2).exists && records.path(3).exists && !records.importMarker(3).exists && !records.importMarker(2).exists);

    // The items a Codex thread's model saw come back as they were written.
    const items = Codex.items(lines.filter!(l => l.nid == "x-1").array);
    assert(items.length == 12 && items[0].text == expected["codexItems"].array[0].text);
}

// A record read as it grows shows what reading it whole shows, across a compaction.
unittest
{
    import std.file : mkdirRecurse, rmdirRecurse, tempDir;
    import std.uuid : randomUUID;

    const dir = buildPath(tempDir, "headcount-records-grow-" ~ randomUUID().toString[0 .. 8]);
    mkdirRecurse(dir);
    scope (exit) rmdirRecurse(dir);
    auto records = new Records(dir);
    string said(string role, string uuid, string text) => `{"type":"` ~ role ~ `","uuid":"` ~ uuid ~ `","message":{"content":` ~ (role == "user" ? quoted(text) : `[{"type":"text","text":` ~ quoted(text) ~ `}]`) ~ `}}`;
    records.addEntries(1, "claude", "c-1", [said("user", "u1", "first"), said("assistant", "a1", "one")]);
    assert(records.history(1).length == 2 && records.history(1) == fullHistory(records.lines(1)));
    records.addEntries(1, "claude", "c-1", [`{"type":"system","subtype":"compact_boundary","uuid":"b1"}`, said("user", "u2", "second")]);
    assert(records.history(1).length == 1 && records.history(1) == fullHistory(records.lines(1)));
    records.addEntries(1, "claude", "c-1", [said("assistant", "a2", "two")]);
    records.addEntries(1, "claude", "c-2", [said("user", "u3", "third")]);
    assert(records.history(1).length == 3 && records.history(1) == fullHistory(records.lines(1)));
    // A place that names its entry is found among those indexed, and one not there is not.
    auto found = records.landings(1, [Records.Delivery(7, `{"runtime":"claude","uuid":"u2"}`), Records.Delivery(8, `{"runtime":"claude","uuid":"u1"}`), Records.Delivery(9, `{"runtime":"claude","uuid":"zz"}`)]);
    assert(found[7].entry == 1 && found[8].compacted && !found[8].entry && !found[9].entry && !found[9].compacted);

    // A message taken in while a turn ran stands where the turn took it in, found by the id it was sent under. What the client queued for itself is not shown.
    static string queued(string uuid, string sent, string mode) => `{"type":"attachment","uuid":"` ~ uuid ~ `","attachment":{"type":"queued_command","commandMode":"` ~ mode ~ `","prompt":"stop there","source_uuid":"` ~ sent ~ `"}}`;
    records.addEntries(1, "claude", "c-2", [queued("q1", "sent-1", "prompt"), queued("q2", "sent-2", "task-notification"), said("assistant", "a3", "stopped")]);
    assert(records.history(1)[$ - 2] == Turnlet.said("user", "stop there") && records.history(1).length == 5 && records.history(1) == fullHistory(records.lines(1)));
    assert(records.landings(1, [Records.Delivery(1, `{"runtime":"claude","uuid":"sent-1"}`)])[1].entry == 4);
}

// A long record is read once, and after that only what was added to it, whatever is asked of it.
unittest
{
    import std.file : mkdirRecurse, rmdirRecurse, tempDir;
    import std.uuid : randomUUID;

    const dir = buildPath(tempDir, "headcount-records-long-" ~ randomUUID().toString[0 .. 8]);
    mkdirRecurse(dir);
    scope (exit) rmdirRecurse(dir);
    auto records = new Records(dir);
    enum LONG = 4000;
    string[] entries;
    Records.Delivery[] sent;
    foreach (i; 0 .. LONG)
    {
        const uuid = "u" ~ i.to!string;
        entries ~= `{"type":"user","uuid":"` ~ uuid ~ `","message":{"content":"said"}}`;
        if (i % 80 == 0) sent ~= Records.Delivery(i + 1, `{"runtime":"claude","uuid":"` ~ uuid ~ `"}`);
    }
    records.addEntries(1, "claude", "c-1", entries);
    records.forget();

    void ask()
    {
        assert(records.lines(1).length >= LONG);
        assert(records.history(1).length >= LONG);
        const found = records.landings(1, sent);
        assert(found.length == sent.length && found[1].entry == 1 && found[81].entry == 81);
    }

    const before = records.parsed;
    ask();
    const once = records.parsed - before;
    assert(once >= LONG && once < LONG + 10);
    ask();
    assert(records.parsed - before == once);
    records.addEntries(1, "claude", "c-1", [`{"type":"user","uuid":"more","message":{"content":"said"}}`]);
    ask();
    assert(records.parsed - before == once + 1);
}

// A record read ahead on another thread is held as one read here, and is not read again.
unittest
{
    import core.thread : Thread;
    import std.file : mkdirRecurse, rmdirRecurse, tempDir;
    import std.uuid : randomUUID;

    const dir = buildPath(tempDir, "headcount-records-ahead-" ~ randomUUID().toString[0 .. 8]);
    mkdirRecurse(dir);
    scope (exit) rmdirRecurse(dir);
    auto records = new Records(dir);
    string said(string uuid) => `{"type":"user","uuid":"` ~ uuid ~ `","message":{"content":"said"}}`;
    records.addEntries(1, "claude", "c-1", [said("u1"), said("u2")]);
    records.forget();
    const whole = fullHistory(parseRecord(records.text(1)));

    const before = records.parsed;
    auto reader = new Thread({ records.warm(1); });
    reader.start();
    reader.join();
    const read = records.parsed;
    assert(read > before && records.history(1) == whole && records.parsed == read);
    assert(records.landings(1, [Records.Delivery(5, `{"runtime":"claude","uuid":"u2"}`)])[5].entry == 2);

    // `ahead` hands a record over only where there is much to read.
    static int handed;
    elsewhere = (Records r, long session) { handed++; r.warm(session); };
    scope (exit) elsewhere = null;
    records.ahead(1);
    assert(!handed);
    records.forget();
    records.ahead(1);
    assert(handed == 1 && records.history(1) == whole);
}

// A transcript whose entries have no key is taken on from where it was read to, and nothing in it twice, whoever takes it in between.
unittest
{
    import std.file : mkdirRecurse, rmdirRecurse, tempDir;
    import std.uuid : randomUUID;
    import headcount.agent : agentBackend;

    const dir = buildPath(tempDir, "headcount-records-follow-" ~ randomUUID().toString[0 .. 8]);
    mkdirRecurse(dir);
    scope (exit) rmdirRecurse(dir);
    auto records = new Records(dir);
    auto codex = agentBackend("codex");
    const file = buildPath(dir, "rollout.jsonl");
    string entry(int n) => `{"type":"event","n":` ~ n.to!string ~ "}";
    AgentBackend.Mark[string] read;
    size_t follow() => records.capture(1, codex, "x-1", file, &read);
    size_t whole() => records.capture(1, codex, "x-1", file);
    string[] held() => records.lines(1).map!(l => l.e.text).array;

    write(file, entry(1) ~ "\n" ~ entry(2) ~ "\n" ~ entry(3)[0 .. 9]);
    assert(follow() == 2 && follow() == 0 && read[file].entries == 2);
    append(file, entry(3)[9 .. $] ~ "\n");
    assert(follow() == 1 && held == [entry(1), entry(2), entry(3)]);
    // Taken whole meanwhile, with a last line that has no end yet: what is followed next is not taken again.
    append(file, entry(4) ~ "\n" ~ entry(5));
    assert(whole() == 2);
    append(file, "\n" ~ entry(6) ~ "\n");
    assert(follow() == 1 && held.length == 6 && held[$ - 1] == entry(6));
    // A record that lost what was read of the file is made good from the whole of it.
    remove(records.path(1));
    records.forget();
    append(file, entry(7) ~ "\n");
    assert(follow() == 7 && held.length == 7 && held[0] == entry(1) && held[$ - 1] == entry(7) && follow() == 0);
}

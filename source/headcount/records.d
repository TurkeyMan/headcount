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
import core.sync.rwmutex : ReadWriteMutex;
import core.time : Duration, minutes, MonoTime;
import std.algorithm : canFind, filter, map, max, min, startsWith;
import std.array : array, join;
import std.conv : to;
import std.file : append, exists, getSize, mkdirRecurse, read, readText, remove, rename, write;
import std.path : buildPath;

import headcount.agent : AgentBackend, agentBackend, RecordLine, shownIn, TURN_ENDED, Turnlet;
import headcount.rawjson : quoted, Raw;
import headcount.zstd : decompress, pack, unpackFile;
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
    import std.string : strip;
    import headcount.rawjson : jsonLines;

    foreach (raw; text.jsonLines)
    {
        const trimmed = raw.strip;
        if (!trimmed.length) continue;
        const l = Raw.parse(trimmed);
        if (!l.isObject) continue;
        auto line = RecordLine(0, null, null, null, null, false, Raw.init, trimmed);
        // All in one pass: a line may be long, and each name asked for is a pass over it.
        foreach (key, value; l.members)
            switch (key)
            {
            case "seq": line.seq = value.integer; break;
            case "at": line.at = value.str; break;
            case "src": line.src = value.str; break;
            case "nid": line.nid = value.str; break;
            case "sub": line.sub = value.str; break;
            case "inherited": line.inherited = value.truthy; break;
            case "e": line.e = value; break;
            default:
            }
        if (line.seq <= last) continue; // a sweep cut short leaves some lines twice
        last = line.seq;
        lines ~= line;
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

/// What can be seen of one segment's lines: its backend reads them.
Turnlet[] visible(const RecordLine[] segment, bool seeded = true, bool whole = false)
{
    auto own = segment.filter!(l => !l.sub.length && (l.src != "harness" || shownIn(l).length)).array;
    foreach (l; own)
        if (l.src != "harness")
        {
            auto backend = agentBackend(l.src);
            return backend is null ? null : backend.visible(own, seeded, whole);
        }
    return own.map!(l => Turnlet.marker(l.e)).array;
}

// One backend session's own lines and the host's markers shown among them, each marker before the entry it names. One
// whose entry has not come stands last, and stays where its turn ended if it never does. `Digest` does the same as lines come.
private const(RecordLine)[] placed(const RecordLine[] lines, string nid)
{
    import std.algorithm : countUntil;

    static string idOf(const RecordLine l)
    {
        auto backend = agentBackend(l.src);
        return backend is null ? null : backend.streamId(l.e);
    }

    const(RecordLine)[] own, waiting;
    foreach (l; lines)
    {
        if (shownIn(l) == nid)
        {
            const before = l.e["before"].str;
            const ptrdiff_t at = before.length ? own.countUntil!(x => idOf(x) == before) : cast(ptrdiff_t) own.length;
            if (at < 0) waiting ~= l;
            else own = own[0 .. at] ~ l ~ own[at .. $];
        }
        else if (l.src == "harness" && l.e["type"].str == TURN_ENDED && l.e["nid"].str == nid)
        {
            own ~= waiting;
            waiting = null;
        }
        else if (l.nid == nid && !l.sub.length)
        {
            if (waiting.length)
            {
                const id = idOf(l);
                own ~= waiting.filter!(w => w.e["before"].str == id).array;
                waiting = waiting.filter!(w => w.e["before"].str != id).array;
            }
            own ~= l;
        }
    }
    return own ~ waiting;
}

/// The whole visible history of a record, segment after segment. History seeded into a later segment appears once, where it ran.
Turnlet[] fullHistory(const RecordLine[] lines)
{
    string[] nids;
    foreach (l; lines)
    {
        const nid = l.src == "harness" ? shownIn(l) : l.sub.length ? null : l.nid;
        if (nid.length && !nids.canFind(nid)) nids ~= nid;
    }
    Turnlet[] all;
    foreach (nid; nids) all ~= visible(placed(lines, nid), false, true);
    return all;
}

/// Set by a server that has other threads to read on: runs `Records.warm` on one while the caller waits without holding its own.
__gshared void function(Records, long session, size_t entries) elsewhere;

/// The entries last shown of a record.
struct Recent
{
    size_t total; /// how many the record shows in all
    const(Turnlet)[] entries;
}

/**
 * What is kept in memory of a record: how far it was read, what tells an entry it holds from a new one, where the
 * texts given to its agent landed, and the last entries it shows. The rest is on disk. A record is tens of megabytes
 * and grows with every step its agent takes, so nothing here is a slice of the record's text, and new lines are
 * read as they come and not the record again.
 */
private final class Digest
{
    // One backend session of the record.
    static final class Part
    {
        string nid;
        AgentBackend.Reader reader; // null where the backend is not known
        size_t total; // how many entries it shows
        Turnlet[] last; // the end of them
        size_t owned; // how many of those hold copies of their own
        size_t[string] at; // by origin, the first entry read from there, counted from 1
        // A marker of the host's own whose entry has not come. It is shown last until then.
        static struct Waiting
        {
            string before;
            Turnlet marker;
        }

        Waiting[] waiting;
        // Every line its client gives an id on its stream, and how many entries were shown before it: a marker can come long
        // after its entry. A record has many of them, so of the id only a hash is kept.
        static struct Place
        {
            ulong id;
            size_t shown;
        }

        Place[] places;
        size_t gone; // how many of those are of lines before the history began anew, where nothing is shown any more

        static ulong hashed(string id) => (cast(ulong) cast(uint) hashOf(id) << 32) | cast(uint) hashOf(id, 1);

        void read(const RecordLine line, string id)
        {
            if (reader is null) return;
            if (id.length && waiting.length)
            {
                show(waiting.filter!(w => w.before == id).map!(w => w.marker).array);
                waiting = waiting.filter!(w => w.before != id).array;
            }
            if (id.length) places ~= Place(hashed(id), total);
            Turnlet[] seen;
            if (reader.read(line, seen))
            {
                total = owned = 0;
                last = null;
                at = null;
                gone = places.length;
            }
            show(seen);
        }

        // Show a marker before the entry it names.
        void mark(string before, Turnlet marker)
        {
            import std.array : insertInPlace;

            if (!before.length) return show([marker]);
            const id = hashed(before);
            foreach (i, p; places)
            {
                if (p.id != id) continue;
                if (i < gone) return;
                const behind = total - p.shown;
                ++total;
                foreach (ref n; at)
                    if (n > p.shown) ++n;
                foreach (ref later; places[i .. $]) ++later.shown;
                if (behind > last.length) return;
                const here = last.length - behind;
                last.insertInPlace(here, marker);
                owned = min(owned, here);
                return;
            }
            waiting ~= Waiting(before.idup, copied(marker));
        }

        // The turn is over, and all its client wrote was read: what waits for an entry that never came stays here.
        void turnEnded()
        {
            show(waiting.map!(w => w.marker).array);
            waiting = null;
        }

        static Turnlet copied(const Turnlet t) => Turnlet(t.role.idup, t.kind, t.id.idup, t.name.idup, t.content.idup, t.origin.idup);

        void show(Turnlet[] seen)
        {
            foreach (t; seen)
            {
                ++total;
                if (t.origin.length && t.origin !in at) at[t.origin.idup] = total;
            }
            last ~= seen;
            // Cut when it has grown to twice what is wanted, so that few lines pay for it.
            if (last.length > 2 * Records.SHOWN)
            {
                const cut = last.length - Records.SHOWN;
                last = last[cut .. $].dup;
                owned = owned > cut ? owned - cut : 0;
            }
        }

        // Give the entries read last copies of their own, so that they do not keep the text they were read from.
        void settle()
        {
            foreach (ref t; last[owned .. $]) t = copied(t);
            owned = last.length;
        }
    }

    Mutex lock; // held while the record is read or written, on whatever thread
    MonoTime used;
    ulong packed, plain; // the sizes of the record's two files when read; of the plain one, up to its last whole line
    long packedAt; // when the compressed one was written
    long seq; // the last line's number
    bool[string] keyed; // the entries held that their backend can tell apart, by session, part and key
    size_t[string] counted; // how many of the others are held, by session and part
    Part[] parts; // the backend sessions, in the order each first appears
    bool[string] origins; // what each line can be found by, where its backend says (`AgentBackend.lineOrigin`)
    AgentBackend.Landable[] landable; // the entries a text may be found as, where its backend does not name them
    long[string][string] landing; // what each backend counted while giving those
    AgentBackend.Mark[string] taken; // how far what the backend's client writes was taken into the record

    this()
    {
        lock = new Mutex;
        used = MonoTime.currTime;
    }

    // The record was written anew: nothing read of it holds. How far its client's own files were read still does.
    void clear()
    {
        packed = plain = packedAt = seq = 0;
        keyed = null;
        counted = null;
        parts = null;
        origins = null;
        landable = null;
        landing = null;
    }

    // Read whole lines of the record's text. Returns how many were new.
    size_t read(string text)
    {
        RecordLine[] lines;
        parseInto(lines, seq, text);
        foreach (l; lines) read(l);
        foreach (p; parts) p.settle();
        return lines.length;
    }

    private void read(const RecordLine l)
    {
        const place = shownIn(l);
        if (place.length) return partOf(place).mark(l.e["before"].str, Turnlet.marker(l.e));
        if (l.src == "harness" && l.e["type"].str == TURN_ENDED) return partOf(l.e["nid"].str).turnEnded();
        if (!l.nid.length) return;
        auto backend = agentBackend(l.src);
        const key = backend is null ? null : backend.entryKey(l.e.text);
        if (key.length) keyed[l.nid ~ "/" ~ l.sub ~ "/" ~ key] = true;
        else if (!l.inherited) counted[l.nid ~ "/" ~ l.sub]++;
        if (l.src == "harness") return;
        if (backend !is null)
        {
            const origin = backend.lineOrigin(l);
            if (origin.length) origins[origin.idup] = true;
            AgentBackend.Landable one;
            if (backend.id !in landing) landing[backend.id] = null;
            if (backend.landable(l, landing[backend.id], one)) landable ~= AgentBackend.Landable(one.src.idup, one.origin.idup, one.nid.idup, one.sha.idup, one.at);
        }
        if (l.sub.length) return;
        auto part = partOf(l.nid);
        // History seeded into a later session appears once, where it ran.
        if (part.reader is null && backend !is null) part.reader = backend.reader(false, true);
        part.read(l, backend is null ? null : backend.streamId(l.e));
    }

    private Part partOf(string nid)
    {
        foreach (p; parts)
            if (p.nid == nid) return p;
        auto part = new Part;
        part.nid = nid.idup;
        parts ~= part;
        return part;
    }

    // The last entries of the whole record: those of its last session, and before them those of the ones before.
    Recent recent(size_t most) const
    {
        Recent found;
        foreach_reverse (p; parts)
        {
            found.total += p.total + p.waiting.length;
            foreach_reverse (w; p.waiting)
                if (found.entries.length < most) found.entries = w.marker ~ found.entries;
            const room = most - found.entries.length;
            if (room) found.entries = p.last[$ - min(room, $) .. $] ~ found.entries;
        }
        return found;
    }

    // Where an origin's entry stands among those of the whole record, counted from 1; 0 when none is shown.
    size_t entryAt(string origin) const
    {
        size_t before;
        foreach (p; parts)
        {
            if (auto n = origin in p.at) return before + *n;
            before += p.total + p.waiting.length;
        }
        return 0;
    }
}

/**
 * The records of a company. Every function here may be called on any thread: a long record is read, and what a
 * turn's client wrote is taken in, without keeping the server's thread.
 */
final class Records
{
    import core.atomic : atomicOp;

    immutable string dir;

    /// How many of a record's last entries can be given without reading it.
    enum SHOWN = 400;
    /// How long what is known of a record is kept after it was last asked for.
    enum KEEP = 15.minutes;
    /// How much of a record may be unread before reading it is worth another thread.
    enum AHEAD_BYTES = 256 * 1024;

    private Digest[long] digests;
    // One whole history, for whoever pages through a record from its start.
    private static struct Whole
    {
        long session;
        ulong size;
        Turnlet[] entries;
        MonoTime used;
    }

    private Whole whole;
    // Whether a record showed anything of a backend session when it had this size.
    private static struct Answered
    {
        string nid;
        ulong size;
        bool any;
    }

    private Answered[long] answered;
    private MonoTime tidied;
    private Mutex lock; // held only to look at what is kept above
    // A record's archive and its plain part are read as one: the sweep puts the one in the other's place in between.
    private ReadWriteMutex swapping;
    version (unittest) private void delegate() betweenParts; // called by a reader that has read the first and not the second
    /// How many lines have been read from the files, over all records: what tells a record read again from one read on.
    shared ulong parsed;

    this(string dir)
    {
        this.dir = dir;
        lock = new Mutex;
        swapping = new ReadWriteMutex;
    }

    string path(long session) const => buildPath(dir, "S-" ~ session.to!string ~ ".jsonl");
    string compressedPath(long session) const => path(session) ~ ".zst";

    /// The record's text: the compressed part, if it was swept, then the plain part written since.
    string text(long session) const
    {
        string all;
        void add(string part)
        {
            all = all.length ? all ~ part : part;
            if (part.length && part[$ - 1] != '\n') all ~= '\n';
        }

        const files = both(session);
        if (files.packed.length) add(cast(string) decompress(files.packed));
        if (files.plain.length) add(files.plain);
        return all;
    }

    // Both files of a record as they stood at one moment.
    private static struct Both
    {
        const(ubyte)[] packed;
        string plain;
    }

    private Both both(long session) const
    {
        Both files;
        synchronized ((cast(ReadWriteMutex) swapping).reader)
        {
            if (compressedPath(session).exists) files.packed = cast(const(ubyte)[]) read(compressedPath(session));
            version (unittest) if (betweenParts !is null) betweenParts();
            if (path(session).exists) files.plain = cast(string) read(path(session));
        }
        return files;
    }

    /// Every line of a record, read from disk.
    RecordLine[] lines(long session) const => parseRecord(text(session));

    // What is known of a record, or null before it was asked for. What nobody has asked for in a while is let go.
    private Digest known(long session)
    {
        synchronized (lock)
        {
            const now = MonoTime.currTime;
            if (now - tidied > 1.minutes)
            {
                tidied = now;
                foreach (id; digests.keys)
                    if (now - digests[id].used > KEEP) digests.remove(id);
                if (now - whole.used > KEEP) whole = Whole.init;
            }
            auto found = session in digests;
            if (found is null) return null;
            found.used = now;
            return *found;
        }
    }

    // What is known of a record, made when there is nothing yet.
    private Digest digest(long session)
    {
        if (auto found = known(session)) return found;
        synchronized (lock)
        {
            if (auto found = session in digests) return *found;
            return digests[session] = new Digest;
        }
    }

    // How a record stands on disk against what was read of it.
    private static struct Standing
    {
        ulong packed, plain;
        long packedAt;
        bool anew; // what was read does not hold

        ulong unread(const Digest d) const => anew ? packed + plain : plain - d.plain;
    }

    private Standing standing(long session, const Digest d) const
    {
        import std.file : timeLastModified;

        const packedPath = compressedPath(session), plainPath = path(session);
        Standing s;
        s.packed = packedPath.exists ? packedPath.getSize : 0;
        s.plain = plainPath.exists ? plainPath.getSize : 0;
        s.packedAt = s.packed ? packedPath.timeLastModified.stdTime : 0;
        s.anew = d.packed != s.packed || d.packedAt != s.packedAt || s.plain < d.plain;
        return s;
    }

    // Read what a record holds that was not read yet. To be called with the digest's lock held.
    private void readOn(long session, Digest d)
    {
        import headcount.linebuffer : eachStretch, LineBuffer;

        const s = standing(session, d);
        if (!s.unread(d) && !s.anew) return;
        size_t lines;
        // What was read before it failed may still point into text that is gone.
        scope (failure) d.clear();
        if (s.anew)
        {
            d.clear();
            if (s.packed)
            {
                LineBuffer buffer;
                void take(string text)
                {
                    lines += d.read(text);
                }

                unpackFile(compressedPath(session), (const(ubyte)[] part) {
                    buffer.put(cast(const(char)[]) part);
                    buffer.handOn(&take);
                });
                buffer.put("\n");
                buffer.handOn(&take, true);
            }
            d.packed = s.packed;
            d.packedAt = s.packedAt;
        }
        // A line still being written is left for the next reading.
        if (s.plain > d.plain)
            d.plain = eachStretch(path(session), d.plain, s.plain, (string text) {
                lines += d.read(text);
                return true;
            });
        atomicOp!"+="(parsed, lines);
    }

    // Do something with what is known of a record, brought up to date.
    private T with_(T)(long session, scope T delegate(Digest) act)
    {
        auto d = digest(session);
        synchronized (d.lock)
        {
            readOn(session, d);
            return act(d);
        }
    }

    /// Read a record so that asking for its last entries, or for all when more are wanted than are kept, is short afterwards.
    void warm(long session, size_t entries = SHOWN)
    {
        if (entries > SHOWN) history(session);
        else with_(session, (Digest d) => d.seq);
    }

    /// Whether asking for a record's last entries now would be short.
    bool ready(long session, size_t entries = SHOWN)
    {
        if (entries > SHOWN)
            synchronized (lock) return size(session) <= AHEAD_BYTES || (whole.session == session && whole.size == size(session));
        auto d = known(session);
        if (d is null) return size(session) <= AHEAD_BYTES;
        if (!d.lock.tryLock()) return false; // someone is reading it
        scope (exit) d.lock.unlock();
        return standing(session, d).unread(d) <= AHEAD_BYTES;
    }

    /**
     * Before asking for a record's last entries on the server's thread: have it read on another where that is long,
     * while the caller waits without holding the thread. Without `elsewhere`, nothing is done and the asking reads.
     */
    void ahead(long session, size_t entries = SHOWN)
    {
        if (elsewhere !is null && !ready(session, entries)) elsewhere(this, session, entries);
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

        if (size(session) > budget) return Nullable!Read.init;
        const files = both(session), packed = files.packed, plain = files.plain;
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
        synchronized ((cast(ReadWriteMutex) swapping).reader)
            foreach (p; [path(session), compressedPath(session)])
                if (p.exists) bytes += p.getSize;
        return bytes;
    }

    /// Forget what is known of a record that was rewritten outside this object, or of all of them.
    void forget(long session = 0)
    {
        synchronized (lock)
        {
            whole = Whole.init;
            if (session)
            {
                digests.remove(session);
                answered.remove(session);
            }
            else
            {
                digests = null;
                answered = null;
            }
        }
    }

    // ── writing ──

    /// Add entries to the end of a record.
    void add(long session, const Entry[] entries)
    {
        import std.datetime.systime : Clock;
        import std.datetime.timezone : UTC;
        import headcount.db : timestamp;
        import headcount.linebuffer : LineBuffer;

        if (!entries.length) return;
        mkdirRecurse(dir);
        const at = Clock.currTime(UTC()).timestamp;
        with_(session, (Digest d) {
            auto seq = d.seq;
            LineBuffer text;
            foreach (e; entries)
            {
                text.put(`{"seq":` ~ (++seq).to!string ~ `,"at":` ~ quoted(at) ~ `,"src":` ~ quoted(e.src) ~ (e.nid.length ? `,"nid":` ~ quoted(e.nid) : "")
                    ~ (e.sub.length ? `,"sub":` ~ quoted(e.sub) : "") ~ `,"e":`);
                text.put(e.e);
                text.put("}\n");
            }
            text.handOn((string all) { append(path(session), all); }, true);
            return seq;
        });
    }

    /// A marker of the host's own in a record: a segment starting, a switch, a handover.
    void mark(long session, string marker)
    {
        add(session, [Entry("harness", null, null, marker)]);
    }

    /// A turn of a backend session is over, and what its client wrote was taken in: a marker whose entry is not there stays where the record ends now.
    void turnEnded(long session, string nid)
    {
        with_(session, (Digest d) {
            if (d.parts.canFind!(p => p.nid == nid && p.waiting.length)) mark(session, `{"type":"` ~ TURN_ENDED ~ `","nid":` ~ quoted(nid) ~ "}");
            return 0;
        });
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
        return with_(session, (Digest d) {
            Entry[] fresh;
            bool[string] these;
            foreach (e; entries)
            {
                const key = entryKey(src, e);
                if (key.length)
                {
                    const full = nid ~ "/" ~ sub ~ "/" ~ key;
                    if (full in d.keyed || full in these) continue;
                    these[full] = true;
                }
                fresh ~= Entry(src, nid, sub, e);
            }
            add(session, fresh);
            return fresh.length;
        });
    }

    /**
     * Take in what a backend's client wrote of a session since it was last taken, adding only what the record lacks:
     * entries not yet held where they can be told apart, and otherwise those beyond the number held. Returns how
     * many were new.
     */
    size_t capture(long session, const AgentBackend backend, string nid, string file)
    {
        return with_(session, (Digest d) {
            size_t added;
            bool lacking;
            long[string] had; // how many entries the record held of each part before this
            backend.capturedSince(file, d.taken, (part) {
                const(string)[] entries = part.entries;
                if (backend.entryKey(entries[0]) is null)
                {
                    if (part.sub !in had)
                    {
                        had[part.sub] = held(session, nid, part.sub);
                        lacking |= had[part.sub] < part.first;
                    }
                    if (lacking) return;
                    entries = entries[min(max(had[part.sub] - cast(long) part.first, 0), $) .. $];
                }
                added += addEntries(session, backend.id, nid, entries, part.sub);
            });
            if (!lacking) return added;
            // The record lacks some of what was read before: the whole is looked at again.
            d.taken = null;
            return added + capture(session, backend, nid, file);
        });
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
        return with_(session, (Digest d) => d.keyed.byKey.canFind!(key => key.startsWith(nid ~ "/")) || d.counted.byKey.canFind!(key => key.startsWith(nid ~ "/")));
    }

    // ── reading ──

    /// What can be seen of one backend session of a record.
    Turnlet[] history(long session, string nid, bool seeded = true, bool ancestors = false) const
    {
        return visible(ancestors ? lineage(session, nid) : lines(session).filter!(l => l.nid == nid).array, seeded);
    }

    /// Whether `history` shows anything of a backend session. The answer is kept while the record stays as it is, for the team list asks each time it is read.
    bool hasHistory(long session, string nid)
    {
        const now = size(session);
        synchronized (lock)
            if (const kept = session in answered)
                if (kept.nid == nid && kept.size == now) return kept.any;
        const any = history(session, nid).length > 0;
        synchronized (lock) answered[session] = Answered(nid, now, any);
        return any;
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

    /// What can be seen of the whole record. The last one asked for is kept, for it is often asked for page by page.
    const(Turnlet)[] history(long session)
    {
        const now = size(session);
        synchronized (lock)
            if (whole.session == session && whole.size == now)
            {
                whole.used = MonoTime.currTime;
                return whole.entries;
            }
        auto entries = fullHistory(lines(session));
        synchronized (lock) whole = Whole(session, now, entries, MonoTime.currTime);
        return entries;
    }

    /// The last entries of what can be seen of the whole record, and how many there are.
    Recent recent(long session, size_t most)
    {
        if (most <= SHOWN) return with_(session, (Digest d) => d.recent(most));
        auto all = history(session);
        return Recent(all.length, all[$ - min(most, $) .. $]);
    }

    // ── where a delivery stands ──

    /// How many entries of a backend session's own the record holds, where its backend's transcript only grows.
    long held(long session, string nid, string sub = null) => with_(session, (Digest d) => cast(long) d.counted.get(nid ~ "/" ~ sub, 0));

    /// The record's last line.
    long seq(long session) => with_(session, (Digest d) => d.seq);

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
    Landing[long] landings(long session, const Delivery[] deliveries)
    {
        if (!deliveries.length) return null;
        return with_(session, (Digest d) => landingsIn(d, deliveries));
    }

    private static Landing[long] landingsIn(const Digest digest, const Delivery[] deliveries)
    {
        import std.algorithm : sort;
        import headcount.agent : agentBackend;

        Landing[long] found;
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
            const origin = backend is null ? null : backend.namesEntries ? backend.landingAmong(digest.origins, s.place) : backend.landingOf(digest.landable, s.place, taken);
            if (origin.length)
            {
                taken[origin] = true;
                landing.entry = digest.entryAt(origin);
                landing.compacted = !landing.entry;
            }
            done[delivery] = landing;
            found[s.id] = landing;
        }
        return found;
    }

    // ── the sweep ──

    /**
     * Compress a record: all of it so far becomes one zstd frame, written beside and renamed into place, and
     * the plain part is removed, which no reader sees half done. Lines added later start a new plain part, folded
     * in by the next sweep. Where a crash left both, the lines in both are told by their number. Returns the
     * bytes before and after; nothing when there is no plain part, or when lines were added meanwhile.
     *
     * This takes seconds for a long record, so it runs beside the server's thread and holds nothing while it does.
     */
    bool compressRecord(long session, out ulong before, out ulong after, scope void delegate() beforeSwap = null)
    {
        import std.stdio : File;

        const plain = path(session), packed = compressedPath(session);
        if (!plain.exists) return false;
        scope (failure) if (exists(packed ~ ".tmp")) remove(packed ~ ".tmp");
        auto d = digest(session);
        ulong[2] parts() => [plain.exists ? plain.getSize : 0, packed.exists ? packed.getSize : 0];
        ulong[2] stood;
        synchronized (d.lock) stood = parts();
        // The lines as stored, first counted and then compressed: a record is too long to hold it whole for this.
        ulong length;
        eachPart(session, (part) { length += part.length; });
        {
            auto frame = File(packed ~ ".tmp", "wb");
            pack(length, (scope put) { eachPart(session, (part) { put(cast(const(ubyte)[]) part); }); }, (part) { frame.rawWrite(part); });
        }
        if (beforeSwap !is null) beforeSwap();
        synchronized (d.lock)
        {
            if (parts() != stood)
            {
                remove(packed ~ ".tmp");
                return false; // the next sweep takes what was added too
            }
            synchronized (swapping.writer)
            {
                rename(packed ~ ".tmp", packed);
                remove(plain);
            }
            d.clear(); // it is read again if somebody asks for it, which nobody has in hours
            after = packed.getSize;
        }
        before = stood[0] + stood[1];
        return true;
    }

    // A record's text a part at a time, each line of it once. A part is overwritten by the next.
    private void eachPart(long session, scope void delegate(const(char)[] part) take) const
    {
        import std.stdio : File;
        import std.string : indexOf;

        long last; // the number of the last line compressed before
        if (compressedPath(session).exists)
        {
            char[] line; // the start of the present line, as far as its number needs
            char ending = '\n';
            unpackFile(compressedPath(session), (const(ubyte)[] bytes) {
                auto part = cast(const(char)[]) bytes;
                take(part);
                ending = part[$ - 1];
                for (;;)
                {
                    const end = part.indexOf('\n');
                    line ~= (end < 0 ? part : part[0 .. end])[0 .. min($, NUMBERED - min(line.length, NUMBERED))];
                    if (end < 0) break;
                    last = max(last, numberOf(line));
                    line.length = 0;
                    line.assumeSafeAppend();
                    part = part[end + 1 .. $];
                }
            });
            last = max(last, numberOf(line));
            if (ending != '\n') take("\n");
        }
        if (!path(session).exists) return;
        auto file = File(path(session), "rb");
        char[] line;
        while (file.readln(line))
        {
            // Lines of a sweep cut short are in both files.
            const number = last ? numberOf(line) : 0;
            if (number && number <= last) continue;
            take(line);
            if (line[$ - 1] != '\n') take("\n");
        }
    }

    // The number a line starts with; 0 for one torn by a crash.
    private enum NUMBERED = 32;
    private static long numberOf(const(char)[] line)
    {
        import std.conv : parse;

        enum START = `{"seq":`;
        if (!line.startsWith(START)) return 0;
        auto digits = line[START.length .. $];
        return digits.length && digits[0] >= '0' && digits[0] <= '9' ? digits.parse!long : 0;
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
    assert(!records.hasHistory(1, "g-1"));
    records.addGemini(1, "g-1", [Turnlet.said("user", "old")], true);
    assert(records.hasHistory(1, "g-1") && !records.hasHistory(1, "x-1") && records.hasHistory(1, "g-1"));
    // The answer is kept, right or wrong, until the record grows.
    records.answered[1].any = false;
    assert(!records.hasHistory(1, "g-1"));
    records.addGemini(1, "g-1", [Turnlet.said("assistant", "Done")]);
    assert(records.hasHistory(1, "g-1"));
    assert(records.hasSegment(1, "c-1") && records.hasSegment(1, "g-1") && !records.hasSegment(1, "x-1"));
    auto stored = records.lines(1);
    assert(stored.length == 6 && stored[5].seq == 6 && stored[1].raw.startsWith(`{"seq":2,"at":"`) && stored[1].raw[38 .. $] == `Z","src":"claude","nid":"c-1","e":` ~ user ~ "}", stored[1].raw);
    assert(stored[3].raw.canFind(`"sub":"subagents/a1","e":{"type":"assistant"`));
    assert(records.claudeEntries(1, "c-1") == [user, title] && records.claudeEntries(1, "c-1", "subagents/a1").length == 1);
    assert(records.history(1) == [Turnlet.said("user", "Write the store"), Turnlet.said("assistant", "Done")]);
    assert(records.history(1, "g-1") == [Turnlet.said("user", "old"), Turnlet.said("assistant", "Done")] && records.history(1, "g-1", false).length == 1);

    ulong before, after;
    // A line added while it is being compressed is kept, and the record stays as it was.
    const crossed = records.size(1);
    assert(!records.compressRecord(1, before, after, { records.mark(1, `{"type":"late"}`); }) && records.size(1) > crossed && !records.compressedPath(1).exists
        && !exists(records.compressedPath(1) ~ ".tmp") && records.lines(1).length == 7);
    write(records.path(1), cast(ubyte[]) read(records.path(1))[0 .. cast(size_t) crossed]);
    records.forget();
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
    // A reader that has the archive in hand gets the plain part that went with it: the sweep waits for it.
    {
        import core.sync.semaphore : Semaphore;
        import core.thread : Thread;
        import core.time : msecs;

        auto made = new Semaphore, swapped = new Semaphore;
        auto sweep = new Thread({
            ulong was, became;
            records.compressRecord(1, was, became, { made.notify(); });
            swapped.notify();
        });
        records.betweenParts = {
            records.betweenParts = null;
            sweep.start();
            made.wait();
            assert(!swapped.wait(200.msecs));
        };
        assert(records.lines(1).map!(l => l.raw).array == stored.map!(l => l.raw).array);
        sweep.join();
        assert(!records.path(1).exists && records.lines(1).map!(l => l.raw).array == stored.map!(l => l.raw).array);
    }
    // A sweep cut short after writing the archive leaves the plain part too: its lines are read once, and compressed once.
    append(records.path(1), stored[2].raw ~ "\n");
    assert(records.lines(1).length == 7);
    assert(records.compressRecord(1, before, after) && cast(string) decompress(cast(ubyte[]) read(records.compressedPath(1))) == stored.map!(l => l.raw ~ "\n").join);
    write(records.path(1), stored[6].raw ~ "\n");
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

    // Only a newline ends a line: an entry's text may hold the other characters that break one.
    assert(parseRecord(`{"seq":1,"src":"claude","nid":"n","e":{"text":"a\u2028b\u0085c"}}` ~ "\n").length == 1);

    // The items a Codex thread's model saw come back as they were written.
    const items = Codex.items(lines.filter!(l => l.nid == "x-1").array);
    assert(items.length == 12 && items[0].text == expected["codexItems"].array[0].text);
}

// A record read as it grows shows what reading it whole shows, across a compaction.
unittest
{
    import std.array : replace;
    import std.file : mkdirRecurse, rmdirRecurse, tempDir;
    import std.range : iota;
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

    // A change of model stands where it was made, for readers only, and what comes after it is counted from there. It is no entry of the backend's.
    const held = records.held(1, "c-2");
    records.mark(1, `{"type":"model_moved","nid":"c-2","text":"Moved."}`);
    records.mark(1, `{"type":"model_moved","nid":"c-9","text":"Moved in a session that has written nothing."}`);
    records.addEntries(1, "claude", "c-2", [said("user", "u4", "after")]);
    const shown = records.history(1);
    assert(shown.length == 8 && shown[5].kind == Turnlet.Kind.marker && shown[5].text == "Moved." && shown == fullHistory(records.lines(1)));
    assert(records.recent(1, 2).entries == shown[$ - 2 .. $] && records.recent(1, 2).total == 8);
    assert(records.landings(1, [Records.Delivery(1, `{"runtime":"claude","uuid":"u4"}`)])[1].entry == 7);
    assert(records.history(1, "c-2").length == 4 && records.held(1, "c-2") == held);

    // One that names an entry stands before it, whichever of the two the record gets first.
    static string moved(string before, string text) => `{"type":"model_moved","nid":"c-3","before":"` ~ before ~ `","text":"` ~ text ~ `"}`;
    string[] shows()
    {
        const all = fullHistory(records.lines(2));
        // Read as it grew, read anew, and read whole, it is the same.
        foreach (r; [records, new Records(dir)])
            foreach (most; [size_t(1), 3, 100])
                assert(r.recent(2, most).total == all.length && r.recent(2, most).entries == all[$ - min(most, $) .. $]);
        return all.map!(t => t.text).array;
    }

    // The client has written nothing yet.
    records.mark(2, moved("f1", "M1"));
    assert(shows() == ["M1"]);
    records.addEntries(2, "claude", "c-3", [said("user", "u1", "ask")]);
    assert(shows() == ["ask", "M1"]);
    records.addEntries(2, "claude", "c-3", [`{"type":"system","subtype":"model_refusal_fallback","uuid":"f1"}`, said("assistant", "a1", "answer")]);
    assert(shows() == ["ask", "M1", "answer"]);
    // The answer is there already.
    records.addEntries(2, "claude", "c-3", [said("user", "u2", "ask again"), said("assistant", "a2", "answer again"), said("user", "u3", "thanks")]);
    records.mark(2, moved("a2", "M2"));
    records.mark(2, moved("a2", "M3"));
    assert(shows() == ["ask", "M1", "answer", "ask again", "M2", "M3", "answer again", "thanks"]);
    assert(records.landings(2, [Records.Delivery(1, `{"runtime":"claude","uuid":"u3"}`)])[1].entry == 8);
    // However long its entry has been there, and not at all where the client has since begun the history anew.
    records.addEntries(2, "claude", "c-3", iota(900).map!(i => said("assistant", "n" ~ i.to!string, "more")).array);
    records.mark(2, moved("a2", "M5"));
    assert(shows()[4 .. 8] == ["M2", "M3", "M5", "answer again"]);
    assert(records.landings(2, [Records.Delivery(1, `{"runtime":"claude","uuid":"u3"}`)])[1].entry == 9);
    records.addEntries(2, "claude", "c-3", [`{"type":"system","subtype":"compact_boundary","uuid":"b1"}`, said("user", "u5", "thanks")]);
    records.mark(2, moved("a2", "M6"));
    assert(shows() == ["thanks"]);
    // Its entry never comes: it stays where the turn ended.
    records.mark(2, moved("lost", "M4"));
    records.turnEnded(2, "c-3");
    records.addEntries(2, "claude", "c-3", [said("user", "u4", "next")]);
    assert(shows()[$ - 3 .. $] == ["thanks", "M4", "next"]);
    // Nothing is noted at the end of a turn that left none waiting.
    const lines = records.lines(2).length;
    records.turnEnded(2, "c-3");
    assert(records.lines(2).length == lines);

    // Codex: before what the model gave next, be it a call or a message, which its completion may announce first.
    static string item(string payload) => `{"type":"response_item","payload":` ~ payload ~ "}";
    static string completed(string id) => `{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","id":"` ~ id ~ `"}}}`;
    records.addEntries(3, "codex", "x-1", [item(`{"type":"message","role":"user","content":[{"type":"input_text","text":"ask"}]}`),
        item(`{"type":"function_call","id":"fc-1","call_id":"call-1","name":"shell","arguments":"ls"}`), completed("call-1"), item(`{"type":"function_call_output","call_id":"call-1","output":"a.d"}`),
        completed("m-1"), item(`{"type":"message","id":"m-1","role":"assistant","content":[{"type":"output_text","text":"answer"}]}`)]);
    foreach (before; ["call-1", "m-1"]) records.mark(3, moved(before, "M").replace("c-3", "x-1"));
    assert(records.recent(3, 9).entries.map!(t => t.text).array == ["ask", "M", "ls", "a.d", "M", "answer"] && records.recent(3, 9).entries == fullHistory(records.lines(3)));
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
        const last = records.recent(1, 3);
        assert(last.total >= LONG && last.entries.length == 3);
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

    // The last entries are those of the whole history, across the sessions of its backend, however many are asked for.
    records.addEntries(1, "claude", "c-2", [`{"type":"user","uuid":"n1","message":{"content":"moved"}}`, `{"type":"user","uuid":"n2","message":{"content":"on"}}`]);
    const all = records.history(1);
    foreach (most; [0, 1, 2, 3, Records.SHOWN, Records.SHOWN + 1, 10 * LONG])
    {
        const last = records.recent(1, most);
        assert(last.total == all.length && last.entries == all[$ - min(most, $) .. $]);
    }
    assert(records.landings(1, [Records.Delivery(1, `{"runtime":"claude","uuid":"n2"}`)])[1].entry == LONG + 3);

    // Many records asked for in turn are each read once.
    foreach (id; 2 .. 14) records.addEntries(id, "claude", "c", entries[0 .. 50]);
    records.forget();
    foreach (id; 2 .. 14) records.warm(id);
    const read = records.parsed;
    foreach (round; 0 .. 3)
        foreach (id; 2 .. 14) assert(records.recent(id, 10).total == 50);
    assert(records.parsed == read);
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
    const whole = fullHistory(parseRecord(records.text(1)));

    records.forget();
    const before = records.parsed;
    auto reader = new Thread({ records.warm(1); });
    reader.start();
    reader.join();
    const read = records.parsed;
    assert(read > before && records.recent(1, 9).entries == whole && records.parsed == read);
    assert(records.landings(1, [Records.Delivery(5, `{"runtime":"claude","uuid":"u2"}`)])[5].entry == 2);

    import std.array : replicate, replace;

    // `ahead` hands a record over only where there is much to read.
    static int handed;
    elsewhere = (Records r, long session, size_t entries) { handed++; r.warm(session, entries); };
    scope (exit) elsewhere = null;
    records.forget();
    records.ahead(1);
    assert(!handed && records.ready(1) && records.ready(7));
    records.addEntries(1, "claude", "c-1", [said("u3").replace("said", "x".replicate(Records.AHEAD_BYTES))]);
    records.ahead(1);
    assert(handed == 1 && records.ready(1) && records.recent(1, 9).total == 3);
    records.forget();
    records.ahead(1);
    assert(handed == 2 && records.ready(1));
    // All of a long record is a longer reading than its end, and is kept for whoever pages through it.
    records.ahead(1, 1000);
    records.ahead(1, 1000);
    assert(handed == 3 && records.recent(1, 1000).total == 3);
}

// A transcript whose entries have no key is taken on from where it was read to, and nothing in it twice, whoever takes it in between.
unittest
{
    import std.array : replicate;
    import std.file : mkdirRecurse, rmdirRecurse, tempDir;
    import std.string : splitLines;
    import std.typecons : Yes;
    import std.uuid : randomUUID;
    import headcount.agent : agentBackend;

    const dir = buildPath(tempDir, "headcount-records-follow-" ~ randomUUID().toString[0 .. 8]);
    mkdirRecurse(dir);
    scope (exit) rmdirRecurse(dir);
    auto records = new Records(dir);
    auto codex = agentBackend("codex");
    const file = buildPath(dir, "rollout.jsonl");
    string entry(int n) => `{"type":"event","n":` ~ n.to!string ~ "}";
    size_t follow() => records.capture(1, codex, "x-1", file);
    string[] held() => records.lines(1).map!(l => l.e.text).array;

    write(file, entry(1) ~ "\n" ~ entry(2) ~ "\n" ~ entry(3)[0 .. 9]);
    assert(follow() == 2 && follow() == 0);
    append(file, entry(3)[9 .. $] ~ "\n");
    assert(follow() == 1 && held == [entry(1), entry(2), entry(3)]);
    // Read from its start by another run of the server, with a last line that has no end yet: nothing is taken again.
    append(file, entry(4) ~ "\n" ~ entry(5));
    records.forget();
    assert(follow() == 1);
    append(file, "\n" ~ entry(6) ~ "\n");
    assert(follow() == 2 && held.length == 6 && held[$ - 1] == entry(6));
    // A record that lost what was read of the file is made good from the whole of it.
    remove(records.path(1));
    records.forget();
    append(file, entry(7) ~ "\n");
    assert(follow() == 7 && held.length == 7 && held[0] == entry(1) && held[$ - 1] == entry(7) && follow() == 0);
    // A long one comes in several parts, and so do the entries a record lacks at its end or altogether.
    string wide(int n) => entry(n)[0 .. $ - 1] ~ `,"text":"` ~ "x".replicate(1 << 17) ~ `"}`;
    foreach (n; 8 .. 48) append(file, wide(n) ~ "\n");
    assert(follow() == 40 && held.length == 47 && held[7] == wide(8) && held[$ - 1] == wide(47) && follow() == 0);
    write(records.path(1), records.text(1).splitLines(Yes.keepTerminator)[0 .. 17].join);
    records.forget();
    assert(follow() == 30 && held.length == 47 && held[$ - 1] == wide(47) && follow() == 0);
    remove(records.path(1));
    records.forget();
    assert(follow() == 47 && held.length == 47 && held[6] == entry(7) && held[$ - 1] == wide(47));
}

// Whether anything that can be reached from an object points into a text. Then the collector must keep all of the text
// for it, however little is pointed at, so this follows pointers as the collector does: any word that looks like one.
version (unittest) private bool pins(const(void)* object, const(char)[] text)
{
    import core.memory : GC;

    const from = cast(size_t) text.ptr, to = from + text.length;
    bool[size_t] visited;
    size_t[] left = [cast(size_t) object];
    while (left.length)
    {
        const at = left[$ - 1];
        left = left[0 .. $ - 1];
        if (at >= from && at < to) return true;
        const block = GC.query(cast(void*) at);
        const base = cast(size_t) block.base;
        if (block.base is null || base in visited) continue;
        visited[base] = true;
        if (block.attr & GC.BlkAttr.NO_SCAN) continue;
        foreach (word; (cast(const(size_t)*) block.base)[0 .. block.size / size_t.sizeof]) left ~= word;
    }
    return false;
}

unittest
{
    // What is remembered of a record holds none of the text it was read from, whichever backend wrote the lines.
    string line(long seq, string src, string nid, string e) => `{"seq":` ~ seq.to!string ~ `,"at":"2026-12-24T00:00:00.000Z","src":"` ~ src ~ `","nid":"` ~ nid ~ `","e":` ~ e ~ "}\n";
    static immutable claude = [
        `{"type":"user","uuid":"u1","message":{"role":"user","content":"Write the store, please"}}`,
        `{"type":"assistant","uuid":"a1","message":{"content":[{"type":"text","text":"I will write it"},{"type":"tool_use","id":"toolu_1","name":"Write","input":{"path":"store.d"}}]}}`,
        `{"type":"user","uuid":"u2","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"It is written now"}]}}`];
    static immutable codex = [
        `{"timestamp":"t1","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Write the store, please"}]}}`,
        `{"timestamp":"t2","type":"response_item","payload":{"type":"function_call","call_id":"call_1","name":"shell","arguments":"{\"command\":\"ls\"}"}}`,
        `{"timestamp":"t3","type":"response_item","payload":{"type":"function_call_output","call_id":"call_1","output":"store.d and more"}}`];
    static immutable gemini = [
        `{"role":"user","kind":"text","text":"Write the store, please"}`,
        `{"role":"assistant","kind":"call","id":"call_1","name":"write_file","input":"store.d and more"}`];
    foreach (src, entries; ["claude": claude, "codex": codex, "gemini": gemini])
    {
        string text;
        foreach (i, e; entries) text ~= line(i + 1, src, "session-of-" ~ src, e);
        auto digest = new Digest;
        assert(digest.read(text) == entries.length && digest.recent(9).entries.length >= entries.length, src);
        assert(!pins(cast(void*) digest, text), "a slice kept of what " ~ src ~ " wrote");
    }
    // One that keeps a slice is found.
    string text = "a text long enough to be cut into pieces".idup;
    auto digest = new Digest;
    digest.keyed[text[2 .. 6]] = true;
    assert(pins(cast(void*) digest, text));
}

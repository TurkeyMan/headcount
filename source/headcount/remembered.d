/**
 * Results of reads, kept until what they were read from changes.
 *
 * Most reads repeat an earlier one: a page is polled, the host makes its rounds, and in between nothing they
 * look at was written. SQLite says, as it compiles a statement, which tables it reads and which it writes. So
 * each table has a count that a write moves on, and a result is good for as long as the counts of the tables
 * it was read from stand.
 *
 * What is worked out from reads is kept the same way: it is good for as long as every read behind it is.
 *
 * A statement that may answer differently though no table changed, one that asks for the time or a random number
 * or about the connection, is never answered from here.
 */
module headcount.remembered;

import d2sqlite3.sqlite3;

/// What compiling a statement showed of it.
final class Touches
{
    size_t[] reads, writes; /// tables, by number
    bool repeatable = true; /// the same tables and parameters give the same answer
    // How often an answer was there, of the last times it was looked for.
    private uint asked, answered;

    /// Whether to look for a kept result this time: not when they are hardly ever there.
    private bool wanted() pure nothrow @nogc
    {
        if (++asked >= AFRESH) asked = answered = 0;
        return asked < TRIAL || answered >= asked / 16;
    }
}

// A statement whose results are never used again is found out after this many, and is tried anew after many more.
private enum TRIAL = 128, AFRESH = 8192;

/// How much is kept. Past either, all is let go: what is in use is soon back.
enum MAX_RESULTS = 20_000, MAX_ROWS = 40_000;

private class Kept
{
    ulong era;
    const(size_t)[] tables;
    ulong[] counts;
    size_t rows;
}

private final class KeptAs(T) : Kept
{
    T value;
}

// The tables behind something being worked out.
private struct Trace
{
    size_t[] tables;
    bool repeatable = true;
}

/// The results kept of one connection.
final class Remembered
{
    private size_t[string] numbers; // tables, by name
    private ulong[] counts; // how often each was written
    private ulong era; // moved on when anything may have changed
    private Kept[string][Touches] results;
    private size_t held, heldRows;
    private Touches gathering;
    private Trace[] traces; // of what is being worked out, the innermost last
    private Kept[string] derived;
    private sqlite3* db;

    /// Whether a statement's results are to be looked for here, and kept when they are not found.
    static bool serves(Touches t) => t.repeatable && t.wanted;

    /// How many reads were answered from here.
    ulong answers;

    /// Listen to a connection. Statements are to be compiled within `gather` from now on.
    void attach(sqlite3* db)
    {
        this.db = db;
        sqlite3_set_authorizer(db, &authorized, cast(void*) this);
        sqlite3_update_hook(db, &updated, cast(void*) this);
    }

    /// Stop listening, before the connection closes.
    void detach()
    {
        if (db is null) return;
        sqlite3_set_authorizer(db, null, null);
        sqlite3_update_hook(db, null, null);
        db = null;
        forget();
    }

    /// Everything may have changed: a transaction was undone, or another connection wrote.
    void forget()
    {
        era++;
        results = null;
        derived = null;
        held = heldRows = 0;
    }

    /// Compile a statement and see what it touches.
    Touches gather(scope void delegate() compile)
    {
        auto touches = gathering = new Touches;
        scope (exit) gathering = null;
        compile();
        return touches;
    }

    /// A statement was run that writes.
    void wrote(const Touches t) nothrow @nogc
    {
        foreach (table; t.writes) counts[table]++;
    }

    /// The rows kept under a key for a statement; false when there are none that still stand.
    bool find(T)(Touches t, string key, out T[] rows)
    {
        auto of = t in results;
        if (of is null) return false;
        auto entry = key in *of;
        if (entry is null || !stands(*entry)) return false;
        auto kept = cast(KeptAs!(T[]))*entry;
        if (kept is null) return false;
        t.answered++;
        answers++;
        rows = kept.value;
        return true;
    }

    /// Keep what a statement read. The rows are the caller's no longer.
    void keep(T)(Touches t, string key, T[] rows)
    {
        if (rows.length > MAX_ROWS / 8) return;
        if (held >= MAX_RESULTS || heldRows + rows.length > MAX_ROWS) forget();
        auto of = &results.require(t, null);
        if (auto old = key in *of)
        {
            held--;
            heldRows -= old.rows;
        }
        auto kept = new KeptAs!(T[]);
        mark(kept, t.reads);
        kept.value = rows;
        kept.rows = rows.length;
        (*of)[key] = kept;
        held++;
        heldRows += rows.length;
    }

    /// A statement was read, from here or not: whatever is being worked out rests on it.
    void looked(const Touches t)
    {
        if (!traces.length) return;
        if (t.repeatable) rest(t.reads);
        else traces[$ - 1].repeatable = false;
    }

    /// What was worked out under a key, or that work done now. It must come from reads alone: not from the time, a file or what is kept in memory.
    T derive(T)(string key, scope T delegate() work)
    {
        if (auto entry = key in derived)
            if (stands(*entry))
                if (auto kept = cast(KeptAs!T)*entry)
                {
                    answers++;
                    if (traces.length) rest(entry.tables);
                    return kept.value;
                }
        traces ~= Trace();
        const depth = traces.length;
        scope (failure) traces = traces[0 .. depth - 1];
        const from = era;
        auto value = work();
        const trace = traces[depth - 1];
        traces = traces[0 .. depth - 1];
        if (traces.length)
        {
            rest(trace.tables);
            if (!trace.repeatable) traces[$ - 1].repeatable = false;
        }
        if (!trace.repeatable || from != era) return value;
        if (derived.length >= MAX_RESULTS) derived = null;
        auto kept = new KeptAs!T;
        mark(kept, trace.tables);
        kept.value = value;
        derived[key] = kept;
        return value;
    }

    private void rest(const size_t[] tables)
    {
        import std.algorithm : canFind;

        auto trace = &traces[$ - 1];
        foreach (table; tables)
            if (!trace.tables.canFind(table)) trace.tables ~= table;
    }

    private bool stands(const Kept entry) const
    {
        if (entry.era != era) return false;
        foreach (i, table; entry.tables)
            if (counts[table] != entry.counts[i]) return false;
        return true;
    }

    private void mark(Kept entry, const size_t[] tables)
    {
        entry.era = era;
        entry.tables = tables;
        entry.counts = new ulong[tables.length];
        foreach (i, table; tables) entry.counts[i] = counts[table];
    }

    private size_t number(const(char)[] table)
    {
        if (auto known = table in numbers) return *known;
        counts ~= 0;
        return numbers[table.idup] = counts.length - 1;
    }

    // What a compiling statement is about to do. It is always let.
    private int see(int action, const(char)[] first, const(char)[] second)
    {
        void add(ref size_t[] to)
        {
            import std.algorithm : canFind;

            const n = number(first);
            if (!to.canFind(n)) to ~= n;
        }

        switch (action)
        {
        case SQLITE_SELECT, SQLITE_RECURSIVE:
            break;
        case SQLITE_READ:
            // The schema tables, and those that stand for a pragma, are written without a sign of it.
            if (first.length >= 7 && (first[0 .. 7] == "sqlite_" || first[0 .. 7] == "pragma_")) gathering.repeatable = false;
            else add(gathering.reads);
            break;
        case SQLITE_INSERT, SQLITE_UPDATE, SQLITE_DELETE:
            add(gathering.writes);
            gathering.repeatable = false;
            break;
        case SQLITE_FUNCTION:
            switch (second)
            {
            case "random", "randomblob", "changes", "total_changes", "last_insert_rowid", "date", "time", "datetime", "julianday", "unixepoch", "strftime", "timediff",
                    "current_date", "current_time", "current_timestamp", "load_extension":
                gathering.repeatable = false;
                break;
            default:
                break;
            }
            break;
        default:
            gathering.repeatable = false;
            break;
        }
        return SQLITE_OK;
    }
}

private const(char)[] text(const(char)* s) nothrow @nogc
{
    import core.stdc.string : strlen;

    return s is null ? null : s[0 .. strlen(s)];
}

private extern (C) int authorized(void* self, int action, const(char)* first, const(char)* second, const(char)*, const(char)*) nothrow
{
    auto of = cast(Remembered) self;
    if (of.gathering is null) return SQLITE_OK; // compiled again by SQLite itself: what it touches is known
    try return of.see(action, text(first), text(second));
    catch (Exception) return SQLITE_DENY;
}

// A row was written, which also happens to tables a statement does not name, through a foreign key.
private extern (C) void updated(void* self, int, const(char)*, const(char)* table, sqlite3_int64) nothrow
{
    auto of = cast(Remembered) self;
    if (auto known = text(table) in of.numbers) of.counts[*known]++;
}

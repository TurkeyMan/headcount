/**
 * Searching the session records a person may read, newest session first.
 *
 * A search reads at most a fixed number of bytes and of sessions at a time, and hands back a cursor to carry
 * on from. Cursors live in memory, for ten minutes, and belong to the caller and query that made them.
 */
module headcount.company.recordsearch;

import core.time : minutes;
import std.algorithm : any, canFind, map, max, min;
import std.array : array, join;
import std.conv : to;
import std.datetime.systime : Clock, SysTime;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.agent : Turnlet;
import headcount.db : DB;
import headcount.company : Company;
import headcount.company.types;

private enum PAGE_BYTES = 16 * 1024 * 1024, SESSIONS_PER_PAGE = 128, EXCERPT_UNITS = 240, MAX_CURSORS = 1024;
private enum CURSOR_LIFETIME = 10.minutes;

// The session the agent a handover brief was given to may read: that agent's id, or null.
private enum HANDOVER_RECIPIENT = "CASE WHEN json_valid(switch_json) THEN
  CASE WHEN COALESCE(json_extract(switch_json, '$.live_handover.given_at'), '') <> ''
    AND COALESCE(json_extract(switch_json, '$.live_handover.failure'), '') = ''
    AND json_type(switch_json, '$.live_handover.to') IN ('integer', 'real')
  THEN json_extract(switch_json, '$.live_handover.to') END
END";

/// What a search asks for.
struct RecordQuery
{
    string query;
    size_t limit = 10; /// matches to a page
    size_t context; /// entries to show on each side of a match
    string cursor; /// where an earlier page of the same query left off
}

/// An entry as a search shows it.
struct Excerpt
{
    size_t entry; /// its number, as record_read counts them
    string role, excerpt;
}

struct RecordMatch
{
    string session, agent;
    Excerpt hit;
    Excerpt[] context;
}

struct RecordMatches
{
    RecordMatch[] matches;
    string nextCursor; /// empty when the search is finished
    size_t skippedLargeRecords; /// records too large to search here; record_read still reads them

    Json json(bool withContext) const
    {
        auto list = Json.emptyArray;
        foreach (m; matches)
        {
            auto one = Json(["session": Json(m.session), "agent": Json(m.agent), "entry": Json(m.hit.entry), "role": Json(m.hit.role), "excerpt": Json(m.hit.excerpt)]);
            if (withContext) one["context"] = Json(m.context.map!(c => Json(["entry": Json(c.entry), "role": Json(c.role), "excerpt": Json(c.excerpt)])).array);
            list ~= one;
        }
        return Json(["matches": list, "next_cursor": nextCursor.length ? Json(nextCursor) : Json(null), "skipped_large_records": Json(skippedLargeRecords)]);
    }
}

// What an entry is searched by.
private string searched(const Turnlet t)
{
    final switch (t.kind)
    {
    case Turnlet.Kind.text: return t.content;
    case Turnlet.Kind.call: return t.name ~ " " ~ t.content;
    case Turnlet.Kind.result: return t.name ~ ": " ~ t.content;
    case Turnlet.Kind.marker: return t.text;
    }
}

// Some of a text around a position, both counted in UTF-16 units as the page's clients count them.
private string excerpt(string text, size_t position = 0)
{
    const start = position > 48 ? position - 48 : 0, end = start + EXCERPT_UNITS;
    const upTo = text.jsSlice(end);
    return (start > 0 ? "…" : "") ~ upTo[text.jsSlice(start).length .. $] ~ (upTo.length < text.length ? "…" : "");
}

final class RecordSearch
{
    private Company company;
    private DB db;

    private static struct Position
    {
        long session = long.max;
        size_t afterEntry;
    }

    private static struct Cursor
    {
        StaffId caller;
        string query;
        Position position;
        SysTime expires;
    }

    private Cursor[string] cursors;
    private string[] issued; // oldest first

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    private Position resume(StaffId by, string query, string token)
    {
        if (!token.length) return Position.init;
        auto cursor = token in cursors;
        if (cursor is null || cursor.expires <= Clock.currTime || cursor.caller != by || cursor.query != query) fail("Search cursor is invalid or expired. Start a new search.");
        return cursor.position;
    }

    private string keep(StaffId by, string query, Position position)
    {
        import std.uuid : randomUUID;

        if (issued.length >= MAX_CURSORS)
        {
            cursors.remove(issued[0]);
            issued = issued[1 .. $];
        }
        const token = randomUUID().toString();
        cursors[token] = Cursor(by, query, position, Clock.currTime + CURSOR_LIFETIME);
        issued ~= token;
        return token;
    }

    // The newest sessions at or below one, whose records the caller may read: a page of them and one more.
    private Session[] candidates(StaffId by, long ceiling)
    {
        const me = company.org.staff(by);
        enum limit = SESSIONS_PER_PAGE + 1;
        if (me.kind == StaffKind.human) return db.list!Session("SELECT * FROM sessions WHERE id<=? ORDER BY id DESC LIMIT ?", ceiling, limit);
        // An agent reads its own, those of the agents it manages, and those handed over to it.
        long[] owners = [by.value];
        foreach (other; db.list!Staff("SELECT * FROM staff WHERE kind='agent' AND id<>?", by))
            if (company.org.managersOf(other).any!(m => m.id == by)) owners ~= other.id.value;
        Session[] found;
        foreach (s; db.list!Session("SELECT * FROM sessions WHERE (staff_id IN (" ~ owners.map!(o => o.to!string).join(",") ~ ") OR (" ~ HANDOVER_RECIPIENT ~ ")=?) AND id<=?
                ORDER BY id DESC LIMIT ?", by, ceiling, limit))
            if (company.sessions.mayReadRecord(by, s)) found ~= s;
        return found;
    }

    /// Search the records the caller may read. Matching is literal and ignores case.
    RecordMatches search(StaffId by, RecordQuery q)
    {
        import std.regex : escaper, matchFirst, regex;

        const pattern = regex(q.query.escaper.to!string, "i");
        auto records = company.records;
        const position = resume(by, q.query, q.cursor);
        const sessions = candidates(by, position.session);
        RecordMatches page;
        RecordMatches upTo(Position next)
        {
            page.nextCursor = keep(by, q.query, next);
            return page;
        }

        size_t bytes;
        foreach (index, session; sessions)
        {
            const afterEntry = position.session == session.id.value ? position.afterEntry : 0;
            const here = Position(session.id.value, afterEntry);
            if (index == SESSIONS_PER_PAGE || bytes == PAGE_BYTES) return upTo(here);
            auto record = records.within(session.id.value, PAGE_BYTES - bytes);
            if (record.isNull)
            {
                // Only a record given the whole budget is called too large; any other ends the page, to be tried first on the next.
                if (bytes > 0) return upTo(here);
                bytes = PAGE_BYTES;
                page.skippedLargeRecords++;
                continue;
            }
            bytes += record.get.bytes;
            const entries = record.get.entries;
            foreach (i; afterEntry .. entries.length)
            {
                const text = searched(entries[i]);
                auto hit = text.matchFirst(pattern);
                if (hit.empty) continue;
                auto match = RecordMatch("S-" ~ session.id.to!string, "@" ~ company.org.staff(session.staff_id).handle, Excerpt(i + 1, entries[i].role, excerpt(text, hit.pre.jsLength)));
                if (q.context)
                    foreach (j; (i > q.context ? i - q.context : 0) .. min(entries.length, i + q.context + 1))
                        if (j != i) match.context ~= Excerpt(j + 1, entries[j].role, excerpt(searched(entries[j])));
                page.matches ~= match;
                if (page.matches.length == q.limit)
                {
                    if (i + 1 < entries.length) return upTo(Position(session.id.value, i + 1));
                    return index + 1 < sessions.length ? upTo(Position(sessions[index + 1].id.value, 0)) : page;
                }
            }
        }
        return page;
    }
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir;
    import std.path : buildPath;
    import std.range : repeat;

    import headcount.company : testCompany, testPosition;
    import headcount.company.org : Hire;
    import headcount.company.context : CompanyContext;
    import headcount.db : now;

    assert(excerpt("short") == "short" && excerpt("a".repeat(300).join) == "a".repeat(240).join ~ "…");
    assert(excerpt("0123456789".repeat(40).join, 100) == "…" ~ "2345678901".repeat(24).join ~ "…" && excerpt("x😀y", 0) == "x😀y");

    auto company = testCompany();
    scope (exit) company.close();
    const home = buildPath(tempDir, "headcount-recordsearch-test");
    if (home.exists) rmdirRecurse(home);
    scope (exit) if (home.exists) rmdirRecurse(home);
    company.db.context = new CompanyContext(home);
    mkdirRecurse(company.db.context.recordsDir);

    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "lead", "Lead", PositionId.init, "worker");
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const lea = company.org.hire(Hire(handle: "lea", kind: StaffKind.agent, position: "lead", manager: "manu")).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "lea")).id;
    const bea = company.org.hire(Hire(handle: "bea", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    long session(StaffId who) => company.db.insert("INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,'done',?,?)", who, now(), now());
    void say(long id, Turnlet[] entries...)
    {
        company.records.addGemini(id, "g-" ~ id.to!string, entries);
    }

    const first = session(ada), second = session(bea), third = session(ada);
    say(first, Turnlet.said("user", "Write the Parser for the store"), Turnlet.call("c1", "Bash", `{"command":"dub test"}`), Turnlet.result("c1", "Bash", "the parser passed"));
    say(second, Turnlet.said("assistant", "Nothing about it here; only a PARSER elsewhere"));
    say(third, Turnlet.said("user", "Unrelated"), Turnlet.said("assistant", "I fixed the parser."), Turnlet.said("user", "Thanks"));

    // A person searches everything, newest session first; context shows the neighbours.
    auto search = company.recordSearch;
    auto all = search.search(manu, RecordQuery("parser", 10, 1));
    assert(all.matches.map!(m => m.session ~ ":" ~ m.hit.entry.to!string).array == ["S-3:2", "S-2:1", "S-1:1", "S-1:3"] && !all.nextCursor.length && !all.skippedLargeRecords, all.json(true).toString);
    assert(all.matches[0] == RecordMatch("S-3", "@ada", Excerpt(2, "assistant", "I fixed the parser."), [Excerpt(1, "user", "Unrelated"), Excerpt(3, "user", "Thanks")]));
    assert(all.matches[3].hit == Excerpt(3, "tool", "Bash: the parser passed") && all.matches[3].context == [Excerpt(2, "assistant", `Bash {"command":"dub test"}`)]);
    assert(all.json(false).toString == search.search(manu, RecordQuery("PARSER")).json(false).toString && all.json(false)["matches"][0]["context"].type == Json.Type.undefined
        && all.json(false)["next_cursor"].type == Json.Type.null_);
    assert(!search.search(manu, RecordQuery("a.c")).matches.length && search.search(manu, RecordQuery(`{"command"`)).matches.length == 1);

    // An agent searches its own and those it manages; a page that fills hands back where to carry on, for the same caller and query only.
    assert(search.search(bea, RecordQuery("parser")).matches.map!(m => m.session).array == ["S-2"] && search.search(lea, RecordQuery("parser")).matches.length == 3);
    auto page = search.search(lea, RecordQuery("parser", 2));
    assert(page.matches.map!(m => m.session ~ ":" ~ m.hit.entry.to!string).array == ["S-3:2", "S-1:1"] && page.nextCursor.length == 36);
    assert(collectExceptionMsg(search.search(manu, RecordQuery("parser", 2, 0, page.nextCursor))) == "Search cursor is invalid or expired. Start a new search.");
    assert(collectExceptionMsg(search.search(lea, RecordQuery("store", 2, 0, page.nextCursor))) == "Search cursor is invalid or expired. Start a new search.");
    auto rest = search.search(lea, RecordQuery("parser", 2, 0, page.nextCursor));
    assert(rest.matches.map!(m => m.session ~ ":" ~ m.hit.entry.to!string).array == ["S-1:3"] && !rest.nextCursor.length);
    // A page that ends with a session's last entry carries on at the next session, and one that ends with the last of all is finished.
    assert(search.search(manu, RecordQuery("parser", 1)).nextCursor.length && !search.search(manu, RecordQuery("passed", 1)).nextCursor.length);
}

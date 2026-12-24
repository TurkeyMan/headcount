/**
 * Side-context memories: notes kept for a person, a role or a project, each a Markdown body under a key with a
 * one-line summary. Sessions are shown the index up front and read a body when they need it.
 */
module headcount.company.memories;

import core.time : msecs;
import std.algorithm : any, canFind, filter, map, min;
import std.array : array, join;
import std.conv : to;
import std.regex : ctRegex, matchFirst, replaceAll;
import std.string : startsWith, strip;
import std.typecons : Nullable;

import headcount.db : DB, found, now, parseTime, timestamp;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.types;

/// A set of memories and how it is written and shown.
struct MemoryScope
{
    Ref owner; /// the person, role or project the memories belong to
    string name; /// "me", "@handle", "P:slug" or a role slug
    string label;
}

/// One memory in full.
struct Memory
{
    string key, value, summary, updated_at, updated_by;
    string scope_;
}

/// One memory as an index shows it: key and one line, without the body.
struct MemoryEntry
{
    string key, summary;
    long chars; /// length of the body
    bool more; /// the body says more than the summary line
    string updated_at, updated_by;
}

/// The index of one scope.
struct ScopeIndex
{
    string scope_, label;
    MemoryEntry[] entries;
}

/// The indexes of every scope a staff member works in.
struct MemoryIndex
{
    static struct Role
    {
        string slug, title;
        MemoryEntry[] entries;
    }

    static struct Project
    {
        string slug, name;
        MemoryEntry[] entries;
    }

    MemoryEntry[] personal;
    Role[] roles;
    Project[] projects;
}

/// An index as a session is shown it: a line for each memory, within a budget.
struct BoundedIndex
{
    static struct Role
    {
        string slug, title;
        string[] lines;
    }

    static struct Project
    {
        string slug, name;
        string[] lines;
    }

    string[] personal;
    Role[] roles;
    Project[] projects;
    string omitted; /// names the scopes left out once the budget was spent; empty when none were
}

/// Entries listed for one scope before the rest are counted, and across all scopes together.
enum INDEX_SCOPE_MAX = 40, INDEX_TOTAL_MAX = 80;
enum MEMORY_FETCH_HINT = "Entries marked with a size have more behind the summary: read one with context_get(scope, key).";

/**
 * One line per memory: personal first, then roles in seat order, then projects. A scope without memories is
 * left out. A memory whose body is its index line reads "key: text"; one with more behind it reads
 * "key — summary (N chars)". A scope cut short ends by pointing to its full index, and scopes with no room
 * left are named once.
 */
BoundedIndex bounded(MemoryIndex index)
{
    import std.conv : to;

    long budget = INDEX_TOTAL_MAX;
    string[] skipped;
    long skippedCount;
    string[] take(MemoryEntry[] entries, string scopeName)
    {
        if (!entries.length) return null;
        if (!budget)
        {
            skipped ~= `"` ~ scopeName ~ `"`;
            skippedCount += entries.length;
            return null;
        }
        const shown = min(cast(long) entries.length, INDEX_SCOPE_MAX, budget);
        budget -= shown;
        auto lines = entries[0 .. shown].map!(e => e.more ? e.key ~ " — " ~ e.summary ~ " (" ~ e.chars.to!string ~ " chars)" : e.key ~ ": " ~ e.summary).array;
        if (shown < entries.length) lines ~= "… " ~ (entries.length - shown).to!string ~ ` more; context_get with scope "` ~ scopeName ~ `" and no key lists them all`;
        return lines;
    }

    BoundedIndex b;
    b.personal = take(index.personal, "me");
    foreach (r; index.roles)
    {
        auto lines = take(r.entries, r.slug);
        if (lines.length) b.roles ~= BoundedIndex.Role(r.slug, r.title, lines);
    }
    foreach (p; index.projects)
    {
        auto lines = take(p.entries, "P:" ~ p.slug);
        if (lines.length) b.projects ~= BoundedIndex.Project(p.slug, p.name, lines);
    }
    if (skipped.length)
        b.omitted = "… " ~ skippedCount.to!string ~ " more memories in " ~ skipped.length.to!string ~ " more scope" ~ (skipped.length > 1 ? "s" : "") ~ " ("
            ~ skipped[0 .. min($, 5)].join(", ") ~ (skipped.length > 5 ? ", …" : "") ~ "); context_get with a scope and no key lists its memories";
    return b;
}

/// Side-context memory limits: a body fits a real memory file; the key and summary line make up the index.
enum CTX_MAX = 32_768, CTX_KEY_MAX = 60;

final class Memories
{
    private Company company;
    private DB db;
    private string latest; // when a memory was last saved here

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /**
     * The scope a name stands for: "me" (the caller's own), "@handle" (someone's own), "P:slug" (a project's) or a
     * role slug (shared by that role's occupants). Anyone reads role and project memories. Personal ones are read
     * by their owner, the owner's managers and humans. With `write`, the caller must also be allowed to change the
     * scope: a role's occupants and managers change its memories, and a project's are changed by those who work on it.
     */
    MemoryScope scopeOf(const Staff by, string name, bool write = false)
    {
        const raw = name.strip.length ? name.strip : "me";
        if (raw == "me" || raw == "@" ~ by.handle) return MemoryScope(company.refer(by.id), "me", "Personal");
        if (raw.startsWith("@"))
        {
            const who = company.org.staff(raw[1 .. $]);
            if (by.kind != StaffKind.human && !company.org.managersOf(who).any!(m => m.id == by.id))
                fail("Personal memories of @" ~ who.handle ~ " are private to them and their managers.");
            return MemoryScope(company.refer(who.id), "@" ~ who.handle, "@" ~ who.handle);
        }
        if (!raw.matchFirst(ctRegex!(`^(p|project):`, "i")).empty)
        {
            const project = company.projects.get(raw);
            if (write && !company.org.canManage(by) && project.lead_id != by.id && !inProject(by.id, project.id))
                fail("You do not work on P:" ~ project.slug ~ ", so you cannot edit its memories.");
            return MemoryScope(company.refer(project.id), "P:" ~ project.slug, project.name);
        }
        const role = company.org.position(raw);
        if (write && !company.org.seatsOf(by.id).any!(p => p.id == role.id) && !company.org.canManage(by))
            fail("You are not seated in " ~ role.slug ~ ", so you cannot edit its context.");
        return MemoryScope(company.refer(role.id), role.slug, role.title);
    }

    /// Whether someone works on a project: seated in one of its roles, or assigned one of its open tickets.
    bool inProject(StaffId staffId, ProjectId projectId)
    {
        return company.org.seatsOf(staffId).any!(p => p.project_id == projectId)
            || db.get("SELECT 1 FROM tickets WHERE assignee_id=? AND project_id=? AND status NOT IN ('done','cancelled')", staffId, projectId).found;
    }

    /**
     * Save a memory. A null summary keeps the stored one; an empty one clears it, and the index then shows the body's first line.
     * `expected` is when the memory was last changed as the caller had read it, empty when it was not there: with anything else there now, nothing is saved.
     */
    void set(const Staff by, string scopeName, string key, string value, Nullable!string summary = Nullable!string.init, Nullable!string expected = Nullable!string.init)
    {
        if (value.jsLength > CTX_MAX)
            fail("Memory bodies are capped at " ~ CTX_MAX.to!string ~ " characters. Split the memory, or put long work material on the ticket or in the vault (reusable knowledge in the knowledge base) and keep a pointer here.");
        if (!value.strip.length) fail("A memory needs a body.");
        const target = scopeOf(by, scopeName, true);
        key = terse(key, CTX_KEY_MAX, "Context key");
        if (!summary.isNull)
        {
            summary = summary.get.replaceAll(ctRegex!`\s+`, " ").strip;
            if (summary.get.jsLength > LINE)
                fail("A memory summary is one line for the index (max " ~ LINE.to!string ~ " chars, got " ~ summary.get.jsLength.to!string ~ ").");
        }
        db.tx({
            auto previous = db.get("SELECT value, summary, updated_at FROM context WHERE owner_type=? AND owner_id=? AND key=?", target.owner.kind, target.owner.row, key);
            if (!expected.isNull)
            {
                const there = previous.found ? previous["updated_at"].get!string : "";
                if (there != expected.get)
                    throw new ChangedMeanwhile(!there.length ? `There is no memory "` ~ key ~ `" any more.` : !expected.get.length ? `There is a memory "` ~ key ~ `" already.`
                        : `The memory "` ~ key ~ `" was changed at ` ~ there ~ `, after it was read.`);
            }
            const line = !summary.isNull ? summary.get : previous.found ? previous["summary"].get!string : "";
            // The time tells one state of a memory from another, so no two get the same, however soon they follow each other.
            auto at = now();
            foreach (before; [latest, previous.found ? previous["updated_at"].get!string : ""])
                if (before >= at && !parseTime(before).isNull) at = timestamp(parseTime(before).get + 1.msecs);
            latest = at;
            db.run(`INSERT INTO context (owner_type,owner_id,key,value,summary,updated_by,updated_at) VALUES (?,?,?,?,?,?,?)
                ON CONFLICT (owner_type,owner_id,key) DO UPDATE SET value=excluded.value, summary=excluded.summary, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
                target.owner.kind, target.owner.row, key, value, line, by.id, at);
            if (!previous.found || previous["value"].get!string != value || previous["summary"].get!string != line)
                announce(by, target, key, previous.found ? "updated" : "added");
        });
    }

    void drop(const Staff by, string scopeName, string key)
    {
        const target = scopeOf(by, scopeName, true);
        db.tx({
            if (db.run("DELETE FROM context WHERE owner_type=? AND owner_id=? AND key=?", target.owner.kind, target.owner.row, key).changes)
                announce(by, target, key, "removed");
        });
    }

    // A changed role memory is told to the role's other occupants; a changed project memory is only recorded. Personal ones are nobody else's business.
    private void announce(const Staff by, MemoryScope target, string key, string action)
    {
        switch (target.owner.kind)
        {
        case Entity.staff: break;
        case Entity.position:
            company.events.emit(Emit(type: "position.context_changed", entity: target.owner, actor: by.id,
                summary: "@" ~ by.handle ~ " " ~ action ~ " shared side-context for [" ~ target.name ~ "]. Read whoami for the current notes.",
                notify: company.org.occupants(target.owner.as!(Entity.position)).map!(o => o.id).array, explicitOnly: true));
            break;
        case Entity.project:
            company.events.emit(Emit(type: "project.context_changed", entity: target.owner, actor: by.id, project_id: Nullable!ProjectId(target.owner.as!(Entity.project)),
                summary: "@" ~ by.handle ~ " " ~ action ~ ` project memory "` ~ key ~ `" in ` ~ target.name ~ ".", explicitOnly: true));
            break;
        default: assert(0, "memories belong to a person, a role or a project");
        }
    }

    /// One memory in full.
    Memory get(const Staff by, string scopeName, string key)
    {
        const target = scopeOf(by, scopeName);
        foreach (m; list(target.owner))
            if (m.key == key)
            {
                m.scope_ = target.name;
                return m;
            }
        const keys = list(target.owner).map!(m => m.key).array;
        fail(`No memory "` ~ key ~ `" in ` ~ target.name ~ "."
            ~ (keys.length ? " Keys: " ~ keys[0 .. min($, 20)].join(", ") ~ (keys.length > 20 ? ", …" : "") : " It has none."));
    }

    /// Every memory of one owner, bodies included.
    Memory[] list(Ref owner)
    {
        return db.list!Memory(`SELECT c.key, c.value, c.summary, c.updated_at, '@'||s.handle AS updated_by FROM context c JOIN staff s ON s.id=c.updated_by
            WHERE c.owner_type=? AND c.owner_id=? ORDER BY c.key`, owner.kind, owner.row);
    }

    /// One owner's memories as index entries.
    MemoryEntry[] index(Ref owner)
    {
        return list(owner).map!((m) {
            const line = memorySummary(m.summary, m.value);
            return MemoryEntry(m.key, line, m.value.jsLength, m.value.strip != line, m.updated_at, m.updated_by);
        }).array;
    }

    /// The index of one named scope.
    ScopeIndex scopeIndex(const Staff by, string scopeName)
    {
        const target = scopeOf(by, scopeName);
        return ScopeIndex(target.name, target.label, index(target.owner));
    }

    /**
     * The indexes a session is shown up front: the person's own, each role they sit in, and the projects they are
     * working in. Those are the project of the session's ticket, while it is open and theirs, and the project of
     * the session's role; when the session's role is not known, the projects of all their roles. Other projects'
     * memories stay readable on demand. Zero means no ticket or no session role.
     */
    MemoryIndex indexFor(StaffId staffId, TicketId ticketId = TicketId.init, PositionId positionId = PositionId.init)
    {
        const seats = company.org.seatsOf(staffId);
        ProjectId[] projectIds;
        void add(Nullable!ProjectId id)
        {
            if (id.get(ProjectId.init) && !projectIds.canFind(id.get)) projectIds ~= id.get;
        }

        if (ticketId)
        {
            const ticket = company.tickets.get(ticketId);
            if (ticket.assignee_id == staffId && !closed(ticket.status)) add(ticket.project_id);
        }
        const sessionRole = seats.filter!(p => p.id == positionId).array;
        foreach (p; sessionRole.length ? sessionRole : seats) add(p.project_id);

        MemoryIndex result;
        result.personal = index(company.refer(staffId));
        foreach (p; seats) result.roles ~= MemoryIndex.Role(p.slug, p.title, index(company.refer(p.id)));
        foreach (id; projectIds)
        {
            const p = company.projects.get(id);
            result.projects ~= MemoryIndex.Project(p.slug, p.name, index(company.refer(p.id)));
        }
        return result;
    }
}

unittest
{
    import std.array : replicate;
    import std.exception : collectException, collectExceptionMsg;
    import std.typecons : Nullable;

    import vibe.data.json : Json;

    import headcount.db : now;
    import headcount.company : Company, testCompany, testPosition;
    import headcount.company.org : Hire;

    auto company = testCompany();
    scope (exit) company.db.close();
    auto server = ProjectId(company.db.insert("INSERT INTO projects (slug,name,created_at,updated_at) VALUES ('server','Server',?,?)", now(), now()));
    auto web = ProjectId(company.db.insert("INSERT INTO projects (slug,name,created_at,updated_at) VALUES ('web','Web',?,?)", now(), now()));
    auto director = company.testPosition("director", "Director", PositionId.init, "standing", true);
    auto coder = company.testPosition("coder", "Coder", director, "worker");
    company.db.run("UPDATE positions SET project_id=? WHERE id=?", server, coder);
    auto manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human, position: "director"));
    auto ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder"));
    auto bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent, position: "coder"));
    auto cy = company.org.hire(Hire(handle: "cy", kind: StaffKind.agent));
    company.db.run("DELETE FROM events");

    // Scopes and who may read or write them.
    assert(company.memories.scopeOf(ada, " ") == MemoryScope(company.refer(ada.id), "me", "Personal") && company.memories.scopeOf(ada, "@ada").name == "me");
    assert(company.memories.scopeOf(manu, "@ada") == MemoryScope(company.refer(ada.id), "@ada", "@ada"));
    assert(collectExceptionMsg(company.memories.scopeOf(bob, "@ada")) == "Personal memories of @ada are private to them and their managers.");
    assert(company.memories.scopeOf(cy, "coder") == MemoryScope(company.refer(coder), "coder", "Coder"));
    assert(collectExceptionMsg(company.memories.scopeOf(cy, "coder", true)) == "You are not seated in coder, so you cannot edit its context.");
    assert(company.memories.scopeOf(cy, "P:server") == MemoryScope(company.refer(server), "P:server", "Server"));
    assert(collectExceptionMsg(company.memories.scopeOf(cy, "project:server", true)) == "You do not work on P:server, so you cannot edit its memories.");
    assert(company.memories.scopeOf(ada, "P:server", true).owner == company.refer(server) && company.memories.scopeOf(manu, "P:web", true).owner == company.refer(web));
    // An open ticket in the project is enough to edit its memories.
    company.db.run("INSERT INTO tickets (kind,title,project_id,assignee_id,created_by,created_at,updated_at) VALUES ('task','T',?,?,?,?,?)", web, cy.id, manu.id, now(), now());
    assert(company.memories.scopeOf(cy, "P:web", true).owner == company.refer(web));

    // Saving, summaries and the index.
    company.memories.set(ada, "me", " build   quirk ", "First line of the body\nmore", Nullable!string("  When   building "));
    auto got = company.memories.get(ada, "me", "build quirk");
    assert(got.scope_ == "me" && got.summary == "When building" && got.updated_by == "@ada");
    company.memories.set(ada, "me", "build quirk", "First line of the body\nmore"); // omitted summary keeps the stored one
    assert(company.memories.get(ada, "me", "build quirk").summary == "When building");
    company.memories.set(ada, "me", "build quirk", "First line of the body\nmore", Nullable!string("")); // empty clears it
    auto index = company.memories.index(company.refer(ada.id));
    assert(index.length == 1 && index[0].summary == "First line of the body" && index[0].more && index[0].chars == 27);
    assert(collectExceptionMsg(company.memories.set(ada, "me", "k", "  ")) == "A memory needs a body.");
    assert(collectExceptionMsg(company.memories.set(ada, "me", "k", "x".replicate(CTX_MAX + 1)))
        == "Memory bodies are capped at 32768 characters. Split the memory, or put long work material on the ticket or in the vault (reusable knowledge in the knowledge base) and keep a pointer here.");
    assert(collectExceptionMsg(company.memories.set(ada, "me", "k", "v", Nullable!string("s".replicate(161))))
        == "A memory summary is one line for the index (max 160 chars, got 161).");
    // Whoever says what they read replaces only that.
    void based(string key, string read)
    {
        company.memories.set(ada, "me", key, "Based on it", Nullable!string.init, Nullable!string(read));
    }

    string outdated(string key, string read) => collectException!ChangedMeanwhile(based(key, read)).msg;
    const last = company.memories.get(ada, "me", "build quirk").updated_at;
    assert(outdated("build quirk", "2020-01-01T00:00:00.000Z") == `The memory "build quirk" was changed at ` ~ last ~ ", after it was read.");
    assert(outdated("build quirk", "") == `There is a memory "build quirk" already.` && outdated("gone", last) == `There is no memory "gone" any more.`);
    assert(company.memories.get(ada, "me", "build quirk").value == "First line of the body\nmore");
    based("build quirk", last);
    based("fresh", "");
    // Saves that fall on one tick of the clock are still told apart, also when the memory was gone in between.
    company.db.run("UPDATE context SET updated_at='2999-01-01T00:00:00.000Z' WHERE key='fresh'");
    based("fresh", "2999-01-01T00:00:00.000Z");
    assert(company.memories.get(ada, "me", "fresh").updated_at == "2999-01-01T00:00:00.001Z" && outdated("fresh", "2999-01-01T00:00:00.000Z").length);
    company.memories.drop(ada, "me", "fresh");
    based("fresh", "");
    assert(company.memories.get(ada, "me", "fresh").updated_at == "2999-01-01T00:00:00.002Z" && outdated("fresh", "2999-01-01T00:00:00.001Z").length);
    assert(company.memories.get(ada, "me", "build quirk").value == "Based on it");
    company.memories.drop(ada, "me", "fresh");
    assert(collectExceptionMsg(company.memories.get(ada, "me", "nope")) == `No memory "nope" in me. Keys: build quirk`);
    assert(collectExceptionMsg(company.memories.get(bob, "me", "nope")) == `No memory "nope" in me. It has none.`);

    // Role memories notify the other occupants once per real change; project memories only record an event.
    company.memories.set(ada, "coder", "checks", "Run the suite");
    company.memories.set(ada, "coder", "checks", "Run the suite"); // unchanged: no second notice
    company.memories.set(ada, "coder", "checks", "Run the full suite");
    auto notices = company.db.all("SELECT n.staff_id, n.body FROM notices n JOIN events e ON e.id=n.event_id WHERE e.type='position.context_changed' ORDER BY n.id");
    assert(notices.length == 2 && notices[0]["staff_id"] == bob.id.value
        && notices[0]["body"] == "@ada added shared side-context for [coder]. Read whoami for the current notes."
        && notices[1]["body"] == "@ada updated shared side-context for [coder]. Read whoami for the current notes.");
    company.memories.set(ada, "P:server", "ci", "CI notes");
    company.memories.drop(ada, "P:server", "ci");
    company.memories.drop(ada, "P:server", "ci"); // nothing left to remove
    auto projectEvents = company.db.all("SELECT summary FROM events WHERE type='project.context_changed' ORDER BY id");
    assert(projectEvents.length == 2 && projectEvents[0]["summary"] == `@ada added project memory "ci" in P:server.`
        && projectEvents[1]["summary"] == `@ada removed project memory "ci" in P:server.`);
    assert(company.db.get("SELECT count(*) n FROM notices n JOIN events e ON e.id=n.event_id WHERE e.type='project.context_changed'")["n"] == 0);
    company.memories.drop(ada, "coder", "checks");
    assert(company.memories.scopeIndex(bob, "coder").entries.length == 0 && company.memories.scopeIndex(bob, "coder").label == "Coder");

    // What a session sees up front: personal, seated roles, and the projects of those roles or of its open ticket.
    company.memories.set(ada, "P:server", "ci", "CI notes");
    auto mine = company.memories.indexFor(ada.id);
    assert(mine.personal.length == 1 && mine.roles[0].slug == "coder" && mine.projects.length == 1
        && mine.projects[0].slug == "server" && mine.projects[0].entries[0].key == "ci");
    auto ticket = TicketId(company.db.get("SELECT id FROM tickets")["id"].get!long);
    assert(company.memories.indexFor(cy.id).projects.length == 0 && company.memories.indexFor(cy.id, ticket).projects[0].slug == "web");
    company.db.run("UPDATE tickets SET status='done'");
    assert(company.memories.indexFor(cy.id, ticket).projects.length == 0);
    assert(company.memories.indexFor(ada.id, TicketId.init, director).projects.length == 1); // not seated there, so every seated role counts
}

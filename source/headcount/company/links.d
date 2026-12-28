/// References between entities, as people write them ("T-12", "kb:slug"), and the links recorded between two entities.
module headcount.company.links;

import std.conv : to;
import std.regex : ctRegex, matchFirst, replaceFirst;
import std.string : strip, toUpper;
import std.typecons : Nullable;

import headcount.db : DB, enumOf, found, now;
import headcount.company : Company;
import headcount.company.types;

final class Links
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// The entity a written reference names: "T-12", "C-5", "V-3", "S-2", "kb:slug" or "P:slug". A ticket, conversation, article or project must exist. A post, "C-5:812", stands for its conversation.
    Ref resolve(string reference)
    {
        auto m = reference.strip.replaceFirst(ctRegex!(`^(C-?\d+):\d+$`, "i"), "$1").matchFirst(ctRegex!(`^([TCVS])-?(\d+)$`, "i"));
        if (!m.empty)
        {
            const id = m[2].to!long;
            switch (m[1].toUpper)
            {
            case "T": return company.refer(company.tickets.get(TicketId(id)).id);
            case "C": return company.refer(company.conversations.get(ConversationId(id)).id);
            case "V": return company.refer(VaultId(id));
            default: return company.refer(SessionId(id));
            }
        }
        if (!reference.matchFirst(ctRegex!(`^kb:`, "i")).empty) return company.refer(company.kb.article(reference[3 .. $]).id);
        if (!reference.matchFirst(ctRegex!(`^(p|project):`, "i")).empty)
            return company.refer(company.projects.get(reference.replaceFirst(ctRegex!`^\w+:`, "")).id);
        fail(`Bad reference "` ~ reference ~ `". Use T-12 (ticket), C-5 (conversation), kb:slug (article), P:slug (project), V-3 (vault).`);
    }

    /// An entity as people write it. One with no short form of its own reads "type:id".
    string label(Ref r)
    {
        string slugOf(string table)
        {
            auto row = db.get("SELECT slug FROM " ~ table ~ " WHERE id=?", r.row);
            return row.found ? row["slug"].get!string : r.row.to!string;
        }

        switch (r.kind)
        {
        case Entity.ticket: return "T-" ~ r.row.to!string;
        case Entity.conversation: return "C-" ~ r.row.to!string;
        case Entity.vault: return "V-" ~ r.row.to!string;
        case Entity.session: return "S-" ~ r.row.to!string;
        case Entity.request: return "D-" ~ r.row.to!string;
        case Entity.article: return "kb:" ~ slugOf("kb_articles");
        case Entity.project: return "P:" ~ slugOf("projects");
        default: return r.kind ~ ":" ~ r.row.to!string;
        }
    }

    /// An entity's reference followed by its title in quotes, when it has one.
    string titled(Ref r)
    {
        string table;
        switch (r.kind)
        {
        case Entity.ticket: table = "tickets"; break;
        case Entity.conversation: table = "conversations"; break;
        case Entity.article: table = "kb_articles"; break;
        case Entity.vault: table = "vault"; break;
        default: return label(r);
        }
        auto row = db.get("SELECT title FROM " ~ table ~ " WHERE id=?", r.row);
        return label(r) ~ (row.found ? ` "` ~ row["title"].get!string ~ `"` : "");
    }

    /// Record that two entities are related. Linking the same two again changes nothing.
    string link(string from, string to, StaffId by, string note = null)
    {
        const f = resolve(from), t = resolve(to);
        db.run("INSERT OR IGNORE INTO links (from_type,from_id,to_type,to_id,note,created_by,created_at) VALUES (?,?,?,?,?,?,?)",
            f.kind, f.row, t.kind, t.row, note.length ? Nullable!string(note) : Nullable!string.init, by, now());
        return "Linked " ~ label(f) ~ " ↔ " ~ label(t);
    }

    /// Everything linked to an entity, in either direction, each with its title and the note on the link.
    string[] of(Ref entity)
    {
        static struct Linked
        {
            Entity type;
            long id;
            Nullable!string note;
        }

        string[] links;
        foreach (l; db.list!Linked(`SELECT to_type AS type, to_id AS id, note FROM links WHERE from_type=? AND from_id=?
            UNION SELECT from_type, from_id, note FROM links WHERE to_type=? AND to_id=?`, entity.kind, entity.row, entity.kind, entity.row))
            links ~= titled(company.refer(l.type, l.id)) ~ (l.note.get("").length ? " — " ~ l.note.get : "");
        return links;
    }
}

unittest
{
    import std.algorithm : startsWith;
    import std.exception : collectExceptionMsg;

    import headcount.db : now;
    import headcount.company : Company, testCompany, HeadcountError;

    auto company = testCompany();
    scope (exit) company.db.close();
    auto me = StaffId(company.db.insert("INSERT INTO staff (handle,name,kind,created_at) VALUES ('manu','Manu','human',?)", now()));
    auto t = TicketId(company.db.insert("INSERT INTO tickets (kind,title,created_by,created_at,updated_at) VALUES ('task','Fix it',?,?,?)", me, now(), now()));
    auto c = ConversationId(company.db.insert("INSERT INTO conversations (title,kind,created_by,created_at,updated_at) VALUES ('Chat','chat',?,?,?)", me, now(), now()));
    auto p = ProjectId(company.db.insert("INSERT INTO projects (slug,name,created_at,updated_at) VALUES ('server','Server',?,?)", now(), now()));
    auto a = ArticleId(company.db.insert("INSERT INTO kb_articles (slug,title,body,created_by,updated_by,created_at,updated_at) VALUES ('how-to','How to','b',?,?,?,?)",
        me, me, now(), now()));

    assert(company.links.resolve(" t-1 ") == company.refer(t) && company.links.resolve("C1") == company.refer(c) && company.links.resolve("C-1:12") == company.refer(c));
    assert(company.links.resolve("V-9") == company.refer(VaultId(9)) && company.links.resolve("S-4") == company.refer(SessionId(4)));
    assert(company.links.resolve("KB:how-to") == company.refer(a));
    assert(company.links.resolve("P:server") == company.refer(p) && company.links.resolve("project:server") == company.refer(p));
    assert(collectExceptionMsg(company.links.resolve("T-99")) == "No such ticket: T-99");
    assert(collectExceptionMsg(company.links.resolve("T-1:12")).startsWith("Bad reference"));
    assert(collectExceptionMsg(company.links.resolve("nope")) == `Bad reference "nope". Use T-12 (ticket), C-5 (conversation), kb:slug (article), P:slug (project), V-3 (vault).`);

    assert(company.links.label(company.refer(a)) == "kb:how-to" && company.links.label(company.refer(ArticleId(77))) == "kb:77");
    assert(company.links.label(company.refer(p)) == "P:server" && company.links.label(company.refer(RequestId(3))) == "D-3");
    assert(company.links.label(company.refer(PositionId(3))) == "position:3");

    assert(company.links.link("T-1", "kb:how-to", me, "background") == "Linked T-1 ↔ kb:how-to");
    company.links.link("C-1", "T-1", me);
    company.links.link("C-1", "T-1", me); // a repeat is ignored
    assert(company.links.of(company.refer(t)) == [`kb:how-to "How to" — background`, `C-1 "Chat"`]
        || company.links.of(company.refer(t)) == [`C-1 "Chat"`, `kb:how-to "How to" — background`]);
    assert(company.links.of(company.refer(a)) == [`T-1 "Fix it" — background`]);

    assert(company.org.staff("@MANU").id == me && company.org.staff(me).handle == "manu");
    assert(collectExceptionMsg(company.org.staff("@nobody")) == "No such staff member: @nobody");
    assert(company.kb.article("kb:how-to").version_ == 1);
    assert(company.sessions.active(me).isNull);
    company.db.run("INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,'done',?,?)", me, now(), now());
    auto live = SessionId(company.db.insert("INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,'idle',?,?)", me, now(), now()));
    assert(company.sessions.active(me).get.id == live && company.sessions.get(live).status == SessionStatus.idle);
}

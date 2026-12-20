/// Tags: one shared vocabulary across tickets, conversations, articles, roles and people.
module headcount.company.tags;

import std.algorithm : canFind, map;
import std.array : array, join, replace;
import std.conv : to;

import headcount.db : DB;
import headcount.company : Company;
import headcount.company.types;

/// A tag, how often it is used, and on what.
struct TagUse
{
    string tag;
    long uses;
    string on_types; /// the entity types carrying it, comma-separated
}

final class Tags
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// Replace an entity's tags.
    void set(Ref entity, const string[] tags)
    {
        db.run("DELETE FROM taggings WHERE entity_type=? AND entity_id=?", entity.kind, entity.row);
        add(entity, tags);
    }

    void add(Ref entity, const string[] tags)
    {
        foreach (t; unique(tags))
        {
            db.run("INSERT OR IGNORE INTO tags (name) VALUES (?)", t);
            db.run("INSERT OR IGNORE INTO taggings (tag_id,entity_type,entity_id) SELECT id,?,? FROM tags WHERE name=?", entity.kind, entity.row, t);
        }
        // A conversation is found by its tags too.
        if (entity.isA(Entity.conversation)) company.conversations.reindex(entity.as!(Entity.conversation));
    }

    string[] of(Ref entity)
    {
        return db.all("SELECT name FROM tags JOIN taggings ON tag_id=tags.id WHERE entity_type=? AND entity_id=? ORDER BY name", entity.kind, entity.row)
            .map!(r => r["name"].get!string).array;
    }

    /// Tags normalised, without repeats or, unless kept, empties.
    static string[] unique(const string[] tags, bool keepEmpty = false)
    {
        string[] names;
        foreach (t; tags)
        {
            const n = normTag(t);
            if ((n.length || keepEmpty) && !names.canFind(n)) names ~= n;
        }
        return names;
    }

    /// An SQL subquery selecting the IDs of the entities of one type that carry every given tag.
    string taggedIds(Entity type, const string[] tags)
    {
        const names = unique(tags, true);
        return "(SELECT entity_id FROM taggings JOIN tags ON tag_id=tags.id WHERE entity_type='" ~ type ~ "'
             AND name IN (" ~ names.map!(t => "'" ~ t.replace("'", "''") ~ "'").join(",") ~ ") GROUP BY entity_id HAVING COUNT(*)="
            ~ names.length.to!string ~ ")";
    }

    /// The vocabulary with use counts, most used first. With `kbOnly`, counting only what the knowledge base view lists: live articles and conversations.
    TagUse[] cloud(bool kbOnly = false)
    {
        if (kbOnly)
            return db.list!TagUse(`SELECT name AS tag, COUNT(*) AS uses, group_concat(DISTINCT taggings.entity_type) AS on_types
                FROM tags JOIN taggings ON tag_id=tags.id LEFT JOIN kb_articles a ON taggings.entity_type='kb_article' AND a.id=taggings.entity_id
                WHERE taggings.entity_type='conversation' OR (taggings.entity_type='kb_article' AND a.archived=0)
                GROUP BY name ORDER BY uses DESC, name`);
        return db.list!TagUse(`SELECT name AS tag, COUNT(*) AS uses, group_concat(DISTINCT entity_type) AS on_types
            FROM tags JOIN taggings ON tag_id=tags.id GROUP BY name ORDER BY uses DESC, name`);
    }
}

unittest
{
    import headcount.db : now;
    import headcount.company : Company, testCompany;

    auto company = testCompany();
    scope (exit) company.db.close();
    auto me = StaffId(company.db.insert("INSERT INTO staff (handle,name,kind,created_at) VALUES ('manu','Manu','human',?)", now()));
    auto c = ConversationId(company.db.insert("INSERT INTO conversations (title,kind,created_by,created_at,updated_at) VALUES ('Port plan','chat',?,?,?)", me, now(), now()));
    auto a = ArticleId(company.db.insert("INSERT INTO kb_articles (slug,title,body,created_by,updated_by,created_at,updated_at) VALUES ('x','X','b',?,?,?,?)", me, me, now(), now()));
    auto old = ArticleId(company.db.insert("INSERT INTO kb_articles (slug,title,body,created_by,updated_by,archived,created_at,updated_at) VALUES ('y','Y','b',?,?,1,?,?)", me, me, now(), now()));
    const ticket = company.refer(TicketId(1));

    company.tags.add(ticket, [" #Web UI ", "web-ui", "", "Backend"]);
    assert(company.tags.of(ticket) == ["backend", "web-ui"]);
    company.tags.set(ticket, ["dlang"]);
    assert(company.tags.of(ticket) == ["dlang"]);

    // Tagging a conversation makes it findable by tag in the search index.
    company.tags.add(company.refer(c), ["dlang", "port"]);
    assert(company.db.get("SELECT rowid FROM conv_fts WHERE conv_fts MATCH 'tags:port'")["rowid"] == c.value);
    company.tags.add(company.refer(a), ["dlang"]);
    company.tags.add(company.refer(old), ["dlang", "stale"]);

    auto cloud = company.tags.cloud();
    assert(cloud[0].tag == "dlang" && cloud[0].uses == 4);
    auto kb = company.tags.cloud(true);
    assert(kb.length == 2 && kb[0].tag == "dlang" && kb[0].uses == 2 && kb[1].tag == "port");

    // Only entities carrying every tag are selected; quotes cannot escape the fragment.
    assert(company.db.all("SELECT id FROM kb_articles WHERE id IN " ~ company.tags.taggedIds(Entity.article, ["dlang", "Stale"])).length == 1);
    assert(company.db.all("SELECT id FROM kb_articles WHERE id IN " ~ company.tags.taggedIds(Entity.article, ["dlang", "o'x"])).length == 0);
}

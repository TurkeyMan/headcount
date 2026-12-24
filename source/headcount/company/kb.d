/// The knowledge base, the search over it and over conversation history, and who knows what.
module headcount.company.kb;

import std.algorithm : canFind, filter, map, min, sort, SwapStrategy;
import std.array : array, join;
import std.conv : to;
import std.regex : ctRegex, matchAll, replaceFirst;
import std.typecons : Nullable;
import std.uni : toLower;

import vibe.data.json : deserializeJson, parseJsonString;
import vibe.data.serialization : embedNullable, optional, storedAs = name;

import headcount.db : DB, found, ftsQuery, now, P;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.peerchats : PeerDelivery, reader, VISIBLE;
import headcount.company.types;

/// An article to create or revise. A null leaves that part of an existing article as it is.
struct KbWrite
{
    StaffId by;
    Nullable!string slug, title, body;
    Nullable!(string[]) tags;
    Nullable!string note; /// what this revision changed
    string[] about; /// references to link the article to
    Nullable!long expected; /// the version the author had read, 0 for none: at any other nothing is saved
}

/// What a save produced.
struct SavedArticle
{
    string slug; /// as a reference, "kb:slug"
    @storedAs("version") long version_;
    string[] tags;
}

/// An article, or one of its versions, as a reader sees it.
struct ArticleView
{
    string slug, title;
    @storedAs("version") long version_;
    long latest_version;
    string[] tags;
    string updated_at, updated_by;
    bool archived;
    string[] related;
    string body;
}

/// One entry of an article's history.
struct Revision
{
    @storedAs("version") long version_;
    string author;
    @embedNullable Nullable!string note;
    string created_at;
}

/// A live article as a session's startup context carries it.
struct StartupArticle
{
    string slug; /// as a reference, "kb:slug"
    @storedAs("version") long version_;
    string body;
}

/// What every session is told about the company.
struct StartupGuidance
{
    string company_name, company_text;
}

/// One thing every review round checks.
struct Criterion
{
    string id, text;
}

/// What is wrong with a list of review criteria, each fault with the path of what it is about under `path`; nothing when it is sound. Texts are trimmed in place.
string[] criteriaIssues(ref Criterion[] list, string path)
{
    import std.regex : ctRegex, matchFirst;
    import std.string : strip;

    string[] issues;
    if (list.length > 30) issues ~= path ~ ": Too big: expected array to have <=30 items";
    bool[string] seen;
    bool repeated;
    foreach (i, ref c; list)
    {
        const at = path ~ "." ~ i.to!string ~ ".";
        if (c.id.matchFirst(ctRegex!`^[a-z0-9][a-z0-9-]{0,39}$`).empty) issues ~= at ~ "id: Criterion id: lowercase letters, digits and hyphens (max 40)";
        c.text = c.text.strip;
        if (!c.text.length) issues ~= at ~ "text: Too small: expected string to have >=1 characters";
        else if (c.text.jsLength > 1000) issues ~= at ~ "text: Too big: expected string to have <=1000 characters";
        if (c.id in seen) repeated = true;
        seen[c.id] = true;
    }
    // Uniqueness is judged only of a list otherwise sound.
    if (!issues.length && repeated) issues ~= path ~ ": Criterion ids must be unique within the list";
    return issues;
}

/// Changes to the guidance sessions start with and the criteria reviews check. What is left out stays as it is.
struct GuidanceUpdate
{
    static struct Text
    {
        string slug, text;
    }

    static struct Criteria
    {
        string slug;
        Criterion[] criteria;
    }

    Nullable!StartupGuidance company;
    Text[] projects, roles;
    Nullable!(Criterion[]) companyCriteria; /// replaces the company's list in full; an empty one clears it
    Criteria[] projectCriteria, roleCriteria;
}

/// The ordered review criteria of the company, of each project and of each role.
struct ReviewCriteria
{
    static struct OfProject
    {
        string slug, name;
        Criterion[] criteria;
    }

    static struct OfRole
    {
        string slug, title;
        Criterion[] criteria;
    }

    Criterion[] company;
    OfProject[] projects;
    OfRole[] roles;
}

/// Where a search looks.
enum SearchPlace : string
{
    kb = "kb",
    conversations = "conversations",
}

/// What to search for, and where.
struct Search
{
    StaffId reader; /// who is asking; another person's cross-company chat is not found
    string query;
    string[] tags;
    SearchPlace[] places; /// empty means everywhere
    long limit = 8;
}

/// What a search found. A place that was not searched is null; messages are searched only by text.
struct SearchResults
{
    static struct Article
    {
        @storedAs("ref") string reference;
        string title;
        string[] tags;
        string updated_at, snippet;
    }

    static struct Conversation
    {
        @storedAs("ref") string reference;
        string title;
        ConversationKind kind;
        ConversationStatus status;
        string[] tags, members;
        string updated_at;
        @optional @embedNullable Nullable!string agenda, summary;
        @optional @embedNullable Nullable!bool cross_company;
        @optional @embedNullable Nullable!PeerDelivery delivery;
    }

    static struct Message
    {
        @storedAs("ref") string reference;
        string title;
        MessageId message_id;
        string author, at, snippet;
    }

    @optional @embedNullable Nullable!(Article[]) articles;
    @optional @embedNullable Nullable!(Conversation[]) conversations;
    @optional @embedNullable Nullable!(Message[]) messages;
}

/// Who holds context on a topic, and what is already recorded about it.
struct Knowledge
{
    static struct Person
    {
        string who;
        StaffKind kind;
        string[] positions;
        string[] because; /// the strongest evidence, at most four lines
        @optional bool paused;
    }

    string[] already_written, past_work;
    Person[] people;
}

final class Kb
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// An article by its slug, written bare or as "kb:slug".
    KbArticle article(string slug)
    {
        auto a = db.one!KbArticle("SELECT * FROM kb_articles WHERE slug=?", bare(slug));
        return a.isNull ? fail("No such knowledge base article: " ~ slug) : a.get;
    }

    private static string bare(string slug)
    {
        return slug.replaceFirst(ctRegex!(`^kb:`, "i"), "");
    }

    /**
     * Create an article, or add a revision to the one a slug names. A new article takes its slug from the given
     * one or from its title, with a number appended when that is taken. Revising an archived article revives it.
     */
    SavedArticle save(KbWrite p)
    {
        if (p.body.get("").jsLength > KB_MAX)
            fail("Articles are short by design (max " ~ KB_MAX.to!string ~ " chars, got " ~ p.body.get.jsLength.to!string
                ~ "). Split it into focused articles that reference each other.");
        return db.tx({
            auto wanted = bare(p.slug.get(""));
            auto existing = db.one!KbArticle("SELECT * FROM kb_articles WHERE slug=?", wanted);
            KbArticle a;
            if (!p.expected.isNull)
            {
                if (p.slug.isNull && p.expected.get) fail("Name the article by its slug to save over a version of it.");
                // The article meant is the one a new article would be called, however its slug was written: no other may come beside it.
                if (existing.isNull)
                {
                    wanted = slugify(p.slug.isNull ? p.title.get("") : wanted);
                    existing = db.one!KbArticle("SELECT * FROM kb_articles WHERE slug=?", wanted);
                }
                const read = p.expected.get, there = existing.isNull ? 0 : existing.get.version_;
                if (read != there)
                    throw new ChangedMeanwhile(!there ? "There is no article kb:" ~ wanted ~ " any more." : !read ? "There is an article kb:" ~ wanted ~ " already."
                        : "This article is at version " ~ there.to!string ~ " now, not " ~ read.to!string ~ ".");
            }
            if (!existing.isNull)
            {
                a = existing.get;
                a.title = p.title.get(a.title);
                a.body = p.body.get(a.body);
                a.version_++;
                db.run("UPDATE kb_articles SET title=?, body=?, version=?, updated_by=?, updated_at=?, archived=0 WHERE id=?", a.title, a.body, a.version_, p.by, now(), a.id);
                if (!p.tags.isNull) company.tags.set(company.refer(a.id), p.tags.get);
            }
            else
            {
                if (!p.title.get("").length || !p.body.get("").length) fail("A new article needs both title and body");
                // With an expectation it is the slug just looked for, and nothing has it.
                const base = !p.expected.isNull ? wanted : slugify(p.slug.isNull ? p.title.get : wanted);
                a = KbArticle(ArticleId.init, base, p.title.get, p.body.get, 1);
                for (auto n = 2; db.get("SELECT 1 FROM kb_articles WHERE slug=?", a.slug).found; n++) a.slug = base ~ "-" ~ n.to!string;
                a.id = ArticleId(db.insert("INSERT INTO kb_articles (slug,title,body,created_by,updated_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
                    a.slug, a.title, a.body, p.by, p.by, now(), now()));
                company.tags.set(company.refer(a.id), p.tags.get(null));
            }
            const tags = company.tags.of(company.refer(a.id)), created = a.version_ == 1;
            db.run("INSERT INTO kb_revisions (article_id,version,title,body,author_id,note,created_at) VALUES (?,?,?,?,?,?,?)",
                a.id, a.version_, a.title, a.body, p.by, p.note, now());
            db.run("DELETE FROM kb_fts WHERE rowid=?", a.id);
            db.run("INSERT INTO kb_fts (rowid,title,body,tags) VALUES (?,?,?,?)", a.id, a.title, a.body, tags.join(" "));
            foreach (reference; p.about) company.links.link("kb:" ~ a.slug, reference, p.by);
            company.events.emit(Emit(type: created ? "kb.created" : "kb.updated", entity: company.refer(a.id), actor: p.by, tags: tags.dup,
                summary: "KB kb:" ~ a.slug ~ ` "` ~ a.title ~ `" ` ~ (created ? "created" : "updated to v" ~ a.version_.to!string) ~ " by @"
                    ~ company.org.staff(p.by).handle ~ " [" ~ tags.join(", ") ~ "]" ~ (p.note.get("").length ? " — " ~ excerpt(p.note.get, 200) : "")));
            return SavedArticle("kb:" ~ a.slug, a.version_, tags.dup);
        });
    }

    /// An article as it stands, or one of its earlier versions (0 means the latest).
    ArticleView show(string slug, long version_ = 0)
    {
        const a = article(slug);
        auto view = ArticleView("kb:" ~ a.slug, a.title, a.version_, a.version_, company.tags.of(company.refer(a.id)), a.updated_at,
            "@" ~ company.org.staff(a.updated_by).handle, a.archived, company.links.of(company.refer(a.id)), a.body);
        if (version_)
        {
            static struct Text
            {
                string title, body;
            }

            auto old = db.one!Text("SELECT title, body FROM kb_revisions WHERE article_id=? AND version=?", a.id, version_);
            if (old.isNull) fail("kb:" ~ a.slug ~ " has no version " ~ version_.to!string);
            view.version_ = version_;
            view.title = old.get.title;
            view.body = old.get.body;
        }
        return view;
    }

    /// An article's revisions, newest first.
    Revision[] history(string slug)
    {
        return db.list!Revision("SELECT r.version, '@'||s.handle AS author, r.note, r.created_at FROM kb_revisions r JOIN staff s ON s.id=r.author_id WHERE article_id=? ORDER BY version DESC",
            article(slug).id);
    }

    /// Take an article out of use. That is a version of its own with the same text, so that nobody who read the one before revives it unawares.
    void archive(string slug, StaffId by)
    {
        db.tx({
            const a = article(slug);
            if (a.archived) return;
            db.run("UPDATE kb_articles SET archived=1, version=version+1, updated_at=? WHERE id=?", now(), a.id);
            db.run("INSERT INTO kb_revisions (article_id,version,title,body,author_id,note,created_at) VALUES (?,?,?,?,?,'archived',?)", a.id, a.version_ + 1, a.title, a.body, by, now());
            company.events.emit(Emit(type: "kb.archived", entity: company.refer(a.id), actor: by, tags: company.tags.of(company.refer(a.id)),
                summary: "KB kb:" ~ a.slug ~ " archived by @" ~ company.org.staff(by).handle));
        });
    }

    // ── what sessions are started with ──

    /// A live article named as "kb:slug"; null when it is missing or archived.
    Nullable!StartupArticle startupArticle(string reference)
    {
        auto a = db.one!KbArticle("SELECT * FROM kb_articles WHERE slug=? AND archived=0", reference.length > 3 ? reference[3 .. $] : "");
        return a.isNull ? Nullable!StartupArticle.init : Nullable!StartupArticle(StartupArticle(reference, a.get.version_, a.get.body));
    }

    /// The company's startup guidance; null until a manager saves some.
    Nullable!StartupGuidance startupGuidance()
    {
        return db.one!StartupGuidance("SELECT company_name,company_text FROM startup_guidance WHERE singleton=1");
    }

    /**
     * Set startup guidance and review criteria for the company, projects and roles. Saving the company's record
     * is what turns the repository's templates on for new sessions. A list of criteria replaces the one stored.
     */
    void setStartupGuidance(StaffId by, GuidanceUpdate u)
    {
        import headcount.company.events : Emit;
        import headcount.db : now;
        import vibe.data.json : serializeToJsonString;

        const me = company.org.staff(by);
        if (!company.org.canManage(me)) fail("Only a manager can configure startup guidance");
        db.tx({
            foreach (p; u.projects) db.run("UPDATE projects SET startup_guidance=?,updated_at=? WHERE id=?", p.text, now(), company.projects.get(p.slug).id);
            foreach (r; u.roles) db.run("UPDATE positions SET role_prompt=? WHERE id=?", r.text, company.org.position(r.slug).id);
            if (!u.company.isNull)
                db.run("INSERT INTO startup_guidance (singleton,company_name,company_text) VALUES (1,?,?)
                    ON CONFLICT (singleton) DO UPDATE SET company_name=excluded.company_name, company_text=excluded.company_text", u.company.get.company_name, u.company.get.company_text);
            foreach (p; u.projectCriteria) db.run("UPDATE projects SET review_criteria=?,updated_at=? WHERE id=?", serializeToJsonString(p.criteria), now(), company.projects.get(p.slug).id);
            foreach (r; u.roleCriteria) db.run("UPDATE positions SET review_criteria=? WHERE id=?", serializeToJsonString(r.criteria), company.org.position(r.slug).id);
            if (!u.companyCriteria.isNull)
            {
                if (startupGuidance().isNull) fail("Save the company startup guidance record (company name) before its review criteria.");
                db.run("UPDATE startup_guidance SET review_criteria=? WHERE singleton=1", serializeToJsonString(u.companyCriteria.get));
            }
            company.events.emit(Emit(type: "startup.guidance_updated", entity: company.refer(by), actor: by, summary: "@" ~ me.handle ~ " updated startup guidance.", explicitOnly: true));
        });
    }

    /// The ordered review criteria of the company, each project and each role.
    ReviewCriteria reviewCriteria()
    {
        static struct Row
        {
            string slug, name, review_criteria;
        }

        static Criterion[] parsed(string json)
        {
            return deserializeJson!(Criterion[])(parseJsonString(json));
        }

        auto guidance = db.get("SELECT review_criteria FROM startup_guidance WHERE singleton=1");
        return ReviewCriteria(guidance.found ? parsed(guidance["review_criteria"].get!string) : null,
            db.list!Row("SELECT slug,name,review_criteria FROM projects ORDER BY slug").map!(p => ReviewCriteria.OfProject(p.slug, p.name, parsed(p.review_criteria))).array,
            db.list!Position("SELECT * FROM positions WHERE deleted_at IS NULL ORDER BY slug").map!(p => ReviewCriteria.OfRole(p.slug, p.title, parsed(p.review_criteria))).array);
    }

    // ── search ──

    /// One search over the knowledge base and conversation history, by text, by tags or by both. Without text, the most recently changed come first.
    SearchResults search(Search opts)
    {
        const q = ftsQuery(opts.query);
        const everywhere = !opts.places.length;
        SearchResults result;
        if (everywhere || opts.places.canFind(SearchPlace.kb))
        {
            static struct Row
            {
                ArticleId id;
                string slug, title, updated_at, snippet;
            }

            const tagged = opts.tags.length ? "AND a.id IN " ~ company.tags.taggedIds(Entity.article, opts.tags) : "";
            auto rows = q.length
                ? db.list!Row(`SELECT a.id, a.slug, a.title, a.updated_at, snippet(kb_fts, 1, '«', '»', '…', 30) AS snippet FROM kb_fts JOIN kb_articles a ON a.id=kb_fts.rowid
                    WHERE kb_fts MATCH ? AND a.archived=0 ` ~ tagged ~ " ORDER BY bm25(kb_fts, 8.0, 1.0, 4.0) LIMIT ?", q, opts.limit)
                : db.list!Row("SELECT a.id, a.slug, a.title, a.updated_at, substr(a.body,1,160) AS snippet FROM kb_articles a WHERE a.archived=0 "
                    ~ tagged ~ " ORDER BY a.updated_at DESC LIMIT ?", opts.limit);
            result.articles = rows.map!(r => SearchResults.Article("kb:" ~ r.slug, r.title, company.tags.of(company.refer(r.id)), day(r.updated_at), r.snippet)).array;
        }
        if (everywhere || opts.places.canFind(SearchPlace.conversations))
        {
            const tagged = opts.tags.length ? "AND c.id IN " ~ company.tags.taggedIds(Entity.conversation, opts.tags) : "";
            auto rows = q.length
                ? db.list!Conversation("SELECT c.* FROM conv_fts JOIN conversations c ON c.id=conv_fts.rowid WHERE conv_fts MATCH ? AND " ~ VISIBLE ~ " " ~ tagged ~ " ORDER BY rank LIMIT ?",
                    q, reader(opts.reader), opts.limit)
                : db.list!Conversation("SELECT c.* FROM conversations c WHERE " ~ VISIBLE ~ " " ~ tagged ~ " ORDER BY c.updated_at DESC LIMIT ?", reader(opts.reader), opts.limit);
            SearchResults.Conversation[] conversations;
            foreach (c; rows)
            {
                auto line = SearchResults.Conversation("C-" ~ c.id.to!string, c.title, c.kind, c.status, company.tags.of(company.refer(c.id)), null, day(c.updated_at),
                    c.agenda.length ? Nullable!string(c.agenda) : Nullable!string.init, c.summary);
                line.members = company.conversations.membership(c.id, line.cross_company, line.delivery);
                conversations ~= line;
            }
            result.conversations = conversations;
            if (q.length)
                result.messages = db.list!(SearchResults.Message)(`SELECT 'C-'||c.id AS reference, c.title, m.id AS message_id, COALESCE(m.remote_author,'@'||s.handle) AS author, substr(m.created_at,1,10) AS at, snippet(messages_fts, 0, '«', '»', '…', 24) AS snippet
                    FROM messages_fts JOIN messages m ON m.id=messages_fts.rowid JOIN conversations c ON c.id=m.conversation_id LEFT JOIN staff s ON s.id=m.author_id
                    WHERE messages_fts MATCH ? AND ` ~ VISIBLE ~ " " ~ tagged ~ " ORDER BY rank LIMIT ?", q, reader(opts.reader), opts.limit);
        }
        return result;
    }

    /**
     * Who already holds context on a topic, and what is already written down about it. People are ranked by their
     * evidence, strongest first: expertise they declare, expertise their role declares, leading a project of that
     * name, writing an article on it, working a ticket on it, owning one, taking part in a discussion of it.
     * The asker and retired staff are left out.
     */
    Knowledge whoKnows(string topic, StaffId askerId = StaffId.init, long limit = 5)
    {
        static struct Score
        {
            StaffId id;
            long n;
            string[] why;
        }

        static struct Tagged
        {
            Entity type;
            long id;
        }

        Score[] scores;
        void add(StaffId id, long weight, string why)
        {
            if (!id || id == askerId) return;
            size_t at = scores.length;
            foreach (i, s; scores)
                if (s.id == id) at = i;
            if (at == scores.length) scores ~= Score(id);
            scores[at].n += weight;
            if (!scores[at].why.canFind(why)) scores[at].why ~= why;
        }

        const q = ftsQuery(topic);
        string[] words;
        foreach (m; topic.toLower.matchAll(ctRegex!`[\p{L}\p{N}_-]{3,}`))
            if (!words.canFind(m.hit)) words ~= m.hit;

        foreach (w; words)
        {
            foreach (r; db.list!Tagged("SELECT entity_type AS type, entity_id AS id FROM taggings JOIN tags ON tag_id=tags.id WHERE name=? AND entity_type IN ('staff','position')", normTag(w)))
            {
                if (r.type == Entity.staff) add(StaffId(r.id), 6, `lists "` ~ w ~ `" as expertise`);
                else
                    foreach (o; company.org.occupants(PositionId(r.id))) add(o.id, 5, company.org.position(PositionId(r.id)).title ~ ` covers "` ~ w ~ `"`);
            }
            foreach (p; db.list!Project("SELECT * FROM projects WHERE slug LIKE ? OR name LIKE ?", "%" ~ w ~ "%", "%" ~ w ~ "%"))
                add(p.lead_id.get(StaffId.init), 4, "leads P:" ~ p.slug);
        }

        KbArticle[] articles;
        if (q.length)
            articles = db.list!KbArticle("SELECT a.* FROM kb_fts JOIN kb_articles a ON a.id=kb_fts.rowid WHERE kb_fts MATCH ? AND a.archived=0 ORDER BY bm25(kb_fts, 8.0, 1.0, 4.0) LIMIT 6", q);
        foreach (a; articles)
            foreach (r; db.all("SELECT DISTINCT author_id FROM kb_revisions WHERE article_id=?", a.id))
                add(StaffId(r["author_id"].get!long), 3, "wrote kb:" ~ a.slug);

        // Tickets are matched on the longer words only; short ones match too much.
        Ticket[] tickets;
        const longer = words.filter!(w => w.jsLength >= 4).array;
        if (longer.length)
        {
            P[] params;
            foreach (w; longer) params ~= [P("%" ~ w ~ "%"), P("%" ~ w ~ "%")];
            tickets = db.list!Ticket("SELECT * FROM tickets WHERE " ~ longer.map!(w => "(title LIKE ? OR brief LIKE ?)").join(" OR ")
                ~ " ORDER BY updated_at DESC LIMIT 12", params);
        }
        foreach (t; tickets)
        {
            add(t.assignee_id.get(StaffId.init), 2, "worked T-" ~ t.id.to!string ~ ` "` ~ excerpt(t.title, 50) ~ `"`);
            add(t.owner_id.get(StaffId.init), 1, "owns T-" ~ t.id.to!string);
        }
        if (q.length)
            foreach (c; db.all("SELECT rowid AS id FROM conv_fts WHERE conv_fts MATCH ? AND rowid NOT IN (SELECT conversation_id FROM peer_chats) ORDER BY rank LIMIT 6", q))
                foreach (m; company.conversations.members(ConversationId(c["id"].get!long))) add(m.id, 1, "took part in C-" ~ c["id"].get!long.to!string);

        Knowledge result;
        result.already_written = articles[0 .. min($, 4)].map!(a => "kb:" ~ a.slug ~ ` "` ~ a.title ~ `"`).array;
        result.past_work = tickets.filter!(t => closed(t.status)).map!(t => "T-" ~ t.id.to!string ~ ` "` ~ excerpt(t.title, 60) ~ `" (` ~ t.status ~ ")").array[0 .. min($, 4)];
        foreach (score; scores.sort!((a, b) => a.n > b.n, SwapStrategy.stable))
        {
            if (result.people.length >= limit) break;
            const s = company.org.staff(score.id);
            if (s.status == StaffStatus.retired) continue;
            result.people ~= Knowledge.Person("@" ~ s.handle, s.kind, company.org.seatsOf(s.id).map!(p => p.title).array, score.why[0 .. min($, 4)], s.status == StaffStatus.paused);
        }
        return result;
    }

    /// The topics a person or a role declares as expertise.
    string[] expertiseOf(Ref entity)
    {
        return company.tags.of(entity);
    }
}

unittest
{
    import std.array : replicate;
    import std.exception : collectException, collectExceptionMsg;
    import std.string : startsWith;
    import std.typecons : Nullable;

    import headcount.db : now;
    import headcount.company : Company, testCompany, testPosition;
    import headcount.company.conversations : OpenConversation;
    import headcount.company.org : Hire;

    alias S = Nullable!string;
    auto company = testCompany();
    scope (exit) company.db.close();
    company.testPosition("dba", "Database Admin");
    auto manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    auto ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "dba")).id;
    auto bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent)).id;

    // A new article gets a slug from its title; a second with the same title gets a suffix.
    auto made = company.kb.save(KbWrite(by: ada, title: S("SQLite Tips"), body: S("Use WAL mode for concurrent readers."), tags: Nullable!(string[])(["SQLite", "db"]), note: S("first")));
    assert(made == SavedArticle("kb:sqlite-tips", 1, ["db", "sqlite"]));
    assert(company.kb.save(KbWrite(by: bob, title: S("SQLite Tips"), body: S("Other."))).slug == "kb:sqlite-tips-2");
    assert(company.db.get("SELECT summary FROM events WHERE type='kb.created' ORDER BY id LIMIT 1")["summary"] == `KB kb:sqlite-tips "SQLite Tips" created by @ada [db, sqlite] — first`);
    assert(collectExceptionMsg(company.kb.save(KbWrite(by: ada, title: S("No body")))) == "A new article needs both title and body");
    auto tooLong = new char[KB_MAX + 1];
    tooLong[] = 'x';
    assert(collectExceptionMsg(company.kb.save(KbWrite(by: ada, title: S("Long"), body: S(tooLong.idup)))).startsWith("Articles are short by design (max 8000 chars, got 8001)."));

    // A revision keeps what it does not change, revives an archived article, and earlier versions stay readable.
    company.kb.archive("kb:sqlite-tips", manu);
    assert(company.kb.show("sqlite-tips").archived && company.kb.startupArticle("kb:sqlite-tips").isNull);
    auto revised = company.kb.save(KbWrite(by: bob, slug: S("KB:sqlite-tips"), body: S("Use WAL mode. Checkpoint with care."), about: ["kb:sqlite-tips-2"]));
    assert(revised.version_ == 3 && revised.tags.length == 2);
    auto latest = company.kb.show("kb:sqlite-tips");
    assert(latest.title == "SQLite Tips" && latest.version_ == 3 && latest.updated_by == "@bob" && !latest.archived);
    assert(latest.related.length == 1 && latest.body == "Use WAL mode. Checkpoint with care.");
    auto original = company.kb.show("kb:sqlite-tips", 1);
    assert(original.body == "Use WAL mode for concurrent readers." && original.version_ == 1 && original.latest_version == 3);
    assert(collectExceptionMsg(company.kb.show("kb:sqlite-tips", 9)) == "kb:sqlite-tips has no version 9");
    // Whoever says what they read replaces only that.
    auto based(string slug, long read) => company.kb.save(KbWrite(by: ada, slug: S(slug), title: S("Based"), body: S("On what was read."), expected: Nullable!long(read)));
    string outdated(string slug, long read) => collectException!ChangedMeanwhile(based(slug, read)).msg;
    assert(outdated("kb:sqlite-tips", 1) == "This article is at version 3 now, not 1." && company.kb.show("kb:sqlite-tips").version_ == 3);
    assert(outdated("kb:sqlite-tips", 0) == "There is an article kb:sqlite-tips already.");
    assert(outdated("kb:gone", 3) == "There is no article kb:gone any more.");
    assert(based("kb:based", 0).version_ == 1 && based("kb:based", 1).version_ == 2);
    // However the slug is written, it is that article, and one found by its title is there already too.
    assert(outdated("SQLite Tips", 0) == "There is an article kb:sqlite-tips already." && based("KB:Based!", 2).slug == "kb:based");
    assert(collectException!ChangedMeanwhile(company.kb.save(KbWrite(by: ada, title: S("SQLite Tips"), body: S("Mine."), expected: Nullable!long(0)))).msg == "There is an article kb:sqlite-tips already.");
    assert(collectExceptionMsg(company.kb.save(KbWrite(by: ada, title: S("SQLite Tips"), body: S("Mine."), expected: Nullable!long(3)))) == "Name the article by its slug to save over a version of it.");
    // Also where the slug is cut short right after a dash, which a second cutting would take off.
    const full = "a".replicate(59);
    assert(based(full, 0).slug == "kb:" ~ full && based(full ~ "-bcd", 0).slug == "kb:" ~ full ~ "-" && outdated(full ~ "-bcd", 0).length);
    // One archived since it was read stays so. Whoever has read it archived may bring it back.
    company.kb.archive("kb:based", manu);
    company.kb.archive("kb:based", manu); // it is already
    assert(outdated("kb:based", 3) == "This article is at version 4 now, not 3." && company.kb.show("kb:based").archived);
    assert(company.kb.history("based")[0].note.get == "archived" && based("kb:based", 4).version_ == 5 && !company.kb.show("kb:based").archived);
    auto history = company.kb.history("sqlite-tips");
    assert(history.length == 3 && history[0].version_ == 3 && history[0].author == "@bob" && history[1].note.get == "archived" && history[2].note.get == "first");
    assert(company.kb.startupArticle("kb:sqlite-tips").get == StartupArticle("kb:sqlite-tips", 3, "Use WAL mode. Checkpoint with care."));

    // Guidance and criteria are empty until a manager saves them.
    assert(company.kb.startupGuidance().isNull && company.kb.reviewCriteria().company.length == 0 && company.kb.reviewCriteria().roles[0].slug == "dba");
    company.db.run("INSERT INTO startup_guidance (singleton,company_name,company_text) VALUES (1,'Acme','Be kind')");
    assert(company.kb.startupGuidance().get.company_name == "Acme");

    // Search by text and by tag, across articles, conversations and messages.
    company.conversations.start(OpenConversation(by: manu, members: ["ada"], title: "Checkpoint stalls", message: "the WAL file keeps growing", tags: ["db"]));
    auto hits = company.kb.search(Search(query: "checkpoint"));
    assert(hits.articles.get.length == 1 && hits.articles.get[0].reference == "kb:sqlite-tips" && hits.articles.get[0].snippet.startsWith("Use WAL mode. «Checkpoint»"));
    assert(hits.conversations.get.length == 1 && hits.conversations.get[0].reference == "C-1" && hits.conversations.get[0].agenda.isNull);
    assert(hits.messages.get.length == 0 && company.kb.search(Search(query: "growing")).messages.get[0].message_id == MessageId(1));
    auto tagged = company.kb.search(Search(tags: ["db"]));
    assert(tagged.articles.get.length == 1 && tagged.conversations.get.length == 1 && tagged.messages.isNull);
    auto onlyKb = company.kb.search(Search(places: [SearchPlace.kb], limit: 1));
    assert(onlyKb.articles.get.length == 1 && onlyKb.conversations.isNull);

    // Who knows: declared expertise outranks authorship, which outranks taking part; the asker is left out.
    company.tags.add(company.refer(company.org.position("dba").id), ["sqlite"]);
    company.db.insert("INSERT INTO tickets (kind,title,status,created_by,assignee_id,created_at,updated_at) VALUES ('task','Tune sqlite checkpoint','done',?,?,?,?)", manu, bob, now(), now());
    auto who = company.kb.whoKnows("SQLite checkpoint", manu);
    assert(who.already_written.length == 2 && who.already_written[0] == `kb:sqlite-tips "SQLite Tips"`);
    assert(who.past_work[0] == `T-1 "Tune sqlite checkpoint" (done)`);
    assert(who.people.length == 2 && who.people[0].who == "@ada" && who.people[0].because[0] == `Database Admin covers "sqlite"`);
    assert(who.people[0].positions == ["Database Admin"] && who.people[1].who == "@bob");
    assert(company.kb.whoKnows("sqlite", ada, 1).people[0].who == "@bob");
    assert(company.kb.expertiseOf(company.refer(company.org.position("dba").id)) == ["sqlite"]);
}

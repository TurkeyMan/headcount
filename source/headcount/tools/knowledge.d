/// Tools for what the company knows: the knowledge base, search, who holds context, and the memories kept in side-context.
module headcount.tools.knowledge;

import std.array : join;
import std.conv : to;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.company.kb : ArticleView, Criterion, Knowledge, KbWrite, Revision, SavedArticle, Search, SearchPlace, SearchResults;
import headcount.company.knowledgequery : KnowledgeType;
import headcount.company.memories : CTX_MAX;
import headcount.company.startup : Startup;
import headcount.company.tags : TagUse;
import headcount.company.types;
import headcount.tools : Caller, doc, optional, tool;
import headcount.wire : toWire;

alias thisModule = headcount.tools.knowledge;

private enum TAGS = "Relevance tags, lowercase (shared vocabulary across KB, conversations, tickets; see tags_list)";
private enum SCOPE = `"me" (default, private to you), one of your position slugs (shared by its occupants) or "P:<project-slug>" (shared by everyone on the project)`;

static assert(CTX_MAX == 32_768, "context_set's description states this limit");

struct StartupHomesBackfill
{
    @optional bool apply;
}

struct HomesBackfilled
{
    bool apply;
    Startup.HomeOutcome[] results;
}

@tool("startup_homes_backfill", "Inventory existing company session homes and optionally create their missing instruction pair. Defaults to preview. Preserves existing instruction files, skips running and missing homes, and never starts or restarts sessions.")
HomesBackfilled startupHomesBackfill(ref Caller c, StartupHomesBackfill a)
{
    import headcount.tools : requireManager;

    requireManager(c);
    return HomesBackfilled(a.apply, c.company.startup.backfillHomes(a.apply));
}

struct ContextSet
{
    string key;
    @doc("Markdown body") string value;
    @doc(SCOPE) Nullable!string scope_;
    @doc(`One line for the index (max 160 chars). Omit to keep the stored summary; "" uses the body's first line.`) Nullable!string summary;
    @doc("The updated_at you read the memory with, or empty when it was not there: if it was changed since, nothing is saved") Nullable!string expected_updated_at;
}

@tool("context_set", "Save a memory in side-context: state that should outlive this session but is not company-wide knowledge (that belongs in the knowledge base). Sessions see only the index of key and summary at start and in whoami; the Markdown body is read on demand with context_get. Bodies up to 32768 characters. Keep memories current and delete stale ones.")
string contextSet(ref Caller c, ContextSet a)
{
    c.company.memories.set(c.company.org.staff(c.staff), a.scope_.get("me"), a.key, a.value, a.summary, a.expected_updated_at);
    return "Saved " ~ a.scope_.get("me") ~ "/" ~ a.key;
}

struct ContextGet
{
    Nullable!string key;
    @doc(SCOPE) Nullable!string scope_;
}

@tool("context_get", "Read side-context memories. With a key, the full Markdown body of that memory. Without one, the whole index of the scope (key, summary, size). Role and project memories are readable by anyone in the company.")
Json contextGet(ref Caller c, ContextGet a)
{
    const me = c.company.org.staff(c.staff);
    return a.key.isNull ? toWire(c.company.memories.scopeIndex(me, a.scope_.get("me"))) : toWire(c.company.memories.get(me, a.scope_.get("me"), a.key.get));
}

struct ContextDelete
{
    string key;
    @doc(SCOPE) Nullable!string scope_;
}

@tool("context_delete", "Remove a side-context memory that is no longer true or needed.")
string contextDelete(ref Caller c, ContextDelete a)
{
    c.company.memories.drop(c.company.org.staff(c.staff), a.scope_.get("me"), a.key);
    return "Deleted";
}

struct WhoKnows
{
    @doc("A subsystem, repo, feature, or question in a few words") string topic;
}

@tool("who_knows", "Find who already holds context on a topic, and what is already written about it. Returns existing articles and finished tickets to read first, then the people to ask, with the evidence for each (declared expertise, articles written, projects led, tickets worked). Use it after search comes up short and before investigating something yourself: a short question to the right person costs far less than rediscovering it.")
Knowledge whoKnows(ref Caller c, WhoKnows a)
{
    return c.company.kb.whoKnows(a.topic, c.staff);
}

struct ExpertiseSet
{
    string[] topics;
}

@tool("expertise_set", "Declare the topics you now hold real working context on (a repo, a subsystem, a domain), so colleagues can find you with who_knows. Keep it honest and current: replace the whole list each time.")
string expertiseSet(ref Caller c, ExpertiseSet a)
{
    c.company.tags.set(c.company.refer(c.staff), a.topics);
    return "Expertise: " ~ (a.topics.length ? a.topics.join(", ") : "(none)");
}

struct SearchArgs
{
    Nullable!string query;
    @doc(TAGS) @optional string[] tags;
    @doc("Default both") @optional SearchPlace[] in_;
    Nullable!long limit;
}

@tool("search", "Search company knowledge: knowledge base articles and conversation history together, by text and/or tags (with neither, lists the most recent). Do this before starting work, before asking a colleague, and before writing a new article.")
SearchResults search(ref Caller c, SearchArgs a)
{
    Search s = {reader: c.staff, query: a.query.get(null), tags: a.tags, places: a.in_};
    if (!a.limit.isNull) s.limit = a.limit.get;
    return c.company.kb.search(s);
}

struct StartupGuidanceSet
{
    static struct Company
    {
        string name, text;
    }

    static struct Record
    {
        string slug, text;
    }

    static struct Scoped
    {
        string slug;
        Criterion[] criteria;
    }

    static struct Criteria
    {
        @doc("Ordered company criteria [{id, text}]; [] clears them") Nullable!(Criterion[]) company;
        @optional Scoped[] projects, roles;
    }

    Nullable!Company company;
    @optional Record[] projects, roles;
    @doc("Ordered {id, text} criteria each review must check off (company, ticket project, assignee role)") Nullable!Criteria review_criteria;
}

struct Saved
{
    bool saved = true;
}

@tool("startup_guidance_set", "Configure startup guidance and review criteria for the company, projects and roles. Saving the company record enables repository templates for new sessions. Omitted fields stay as they are. A criteria list replaces the stored list in full; every new review round must answer each applicable criterion by id.", false, true)
Saved startupGuidanceSet(ref Caller c, StartupGuidanceSet a)
{
    import std.array : join;
    import std.string : strip;
    import headcount.company.kb : criteriaIssues, GuidanceUpdate, StartupGuidance;
    import headcount.tools : requireManager;

    requireManager(c);
    string[] bad;
    void text(string path, string value)
    {
        if (value.jsLength > 8000) bad ~= path ~ ": Too big: expected string to have <=8000 characters";
    }

    GuidanceUpdate u;
    if (!a.company.isNull)
    {
        const name = a.company.get.name.strip;
        if (!name.length) bad ~= "company.name: Too small: expected string to have >=1 characters";
        else if (name.jsLength > 160) bad ~= "company.name: Too big: expected string to have <=160 characters";
        text("company.text", a.company.get.text);
        u.company = StartupGuidance(name, a.company.get.text);
    }
    GuidanceUpdate.Text[] records(string path, StartupGuidanceSet.Record[] list)
    {
        GuidanceUpdate.Text[] texts;
        if (list.length > 100) bad ~= path ~ ": Too big: expected array to have <=100 items";
        foreach (i, r; list)
        {
            text(path ~ "." ~ i.to!string ~ ".text", r.text);
            texts ~= GuidanceUpdate.Text(r.slug, r.text);
        }
        return texts;
    }

    u.projects = records("projects", a.projects);
    u.roles = records("roles", a.roles);
    if (!a.review_criteria.isNull)
    {
        auto given = a.review_criteria.get;
        if (!given.company.isNull)
        {
            auto list = given.company.get;
            bad ~= criteriaIssues(list, "review_criteria.company");
            u.companyCriteria = list;
        }
        GuidanceUpdate.Criteria[] scoped(string path, StartupGuidanceSet.Scoped[] lists)
        {
            GuidanceUpdate.Criteria[] all;
            if (lists.length > 100) bad ~= path ~ ": Too big: expected array to have <=100 items";
            foreach (i, s; lists)
            {
                auto list = s.criteria;
                bad ~= criteriaIssues(list, path ~ "." ~ i.to!string ~ ".criteria");
                all ~= GuidanceUpdate.Criteria(s.slug, list);
            }
            return all;
        }

        u.projectCriteria = scoped("review_criteria.projects", given.projects);
        u.roleCriteria = scoped("review_criteria.roles", given.roles);
    }
    if (bad.length) fail("Bad arguments for startup_guidance_set: " ~ bad.join("; "));
    c.company.kb.setStartupGuidance(c.staff, u);
    return Saved();
}

struct KnowledgeQueryArgs
{
    @optional KnowledgeType[] types;
    @optional string[] tags;
    Nullable!string query, continuation;
}

@tool("knowledge_query", "Opt-in Knowledge Base search over actual articles, conversations and tickets in the caller context. No types means all three; types OR, tags AND text. Each bounded batch returns counts and tag overlaps for that batch only. Accumulate continuations for full discovery; counts remain incomplete until complete=true. Legacy search and tags_list are unchanged.")
Json knowledgeQuery(ref Caller c, KnowledgeQueryArgs a)
{
    import std.array : join;
    import std.string : strip;
    import headcount.company.knowledgequery : KnowledgeQuery;

    string[] bad;
    if (a.types.length > 3) bad ~= "types: Too big: expected array to have <=3 items";
    if (a.tags.length > 20) bad ~= "tags: Too big: expected array to have <=20 items";
    string[] tags;
    foreach (i, tag; a.tags)
    {
        tags ~= tag.strip;
        if (!tags[$ - 1].length) bad ~= "tags." ~ i.to!string ~ ": Too small: expected string to have >=1 characters";
        else if (tags[$ - 1].jsLength > 80) bad ~= "tags." ~ i.to!string ~ ": Too big: expected string to have <=80 characters";
    }
    if (a.query.get("").jsLength > 300) bad ~= "query: Too big: expected string to have <=300 characters";
    if (a.continuation.get("").jsLength > 2000) bad ~= "continuation: Too big: expected string to have <=2000 characters";
    if (bad.length) fail("Bad arguments for knowledge_query: " ~ bad.join("; "));
    return c.company.knowledgeSearch.search(c.staff, KnowledgeQuery(a.types, tags, a.query.get(""), a.continuation.get("")));
}

struct KbRead
{
    @doc("e.g. kb:deploy-process") string slug;
    Nullable!long version_;
}

@tool("kb_read", "Read a knowledge base article.")
ArticleView kbRead(ref Caller c, KbRead a)
{
    return c.company.kb.show(a.slug, a.version_.get(0));
}

struct KbWriteArgs
{
    Nullable!string slug, title;
    @doc("Markdown. Short and factual.") Nullable!string body;
    @doc(TAGS) Nullable!(string[]) tags;
    @doc("One line on what changed and why") Nullable!string note;
    @doc(`Related references, e.g. ["C-5","T-12"]`) @optional string[] about;
    @doc("The version you read, or 0 when the article was not there: if it is at another by now, nothing is saved") Nullable!long expected_version;
}

@tool("kb_write", "Create or update a knowledge base article. The KB holds reusable knowledge: how something works, conventions and decisions others (or a future you) will need. It is not for work records: ticket progress, findings and evidence go on the ticket (ticket_note, items, result), review verdicts in review_submit, files in vault_store, handovers in handover_give. Keep each article short and about one thing; update the existing article rather than adding a near-duplicate. Pass slug to update; omit it to create.")
SavedArticle kbWrite(ref Caller c, KbWriteArgs a)
{
    return c.company.kb.save(KbWrite(c.staff, a.slug, a.title, a.body, a.tags, a.note, a.about, a.expected_version));
}

struct Slug
{
    string slug;
}

@tool("kb_history", "Revision history of an article.")
Revision[] kbHistory(ref Caller c, Slug a)
{
    return c.company.kb.history(a.slug);
}

@tool("kb_archive", "Archive an article that is obsolete (it stops appearing in search).")
string kbArchive(ref Caller c, Slug a)
{
    c.company.kb.archive(a.slug, c.staff);
    return "Archived";
}

enum TagScope : string
{
    kb = "kb",
}

struct TagsList
{
    @doc(`"kb": count only what the knowledge base lists (live articles and conversations)`) Nullable!TagScope scope_;
}

@tool("tags_list", `The tag vocabulary in use, with counts. Reuse existing tags before inventing new ones. scope "kb" counts only live articles and conversations, as the knowledge base view lists them.`)
TagUse[] tagsList(ref Caller c, TagsList a)
{
    return c.company.tags.cloud(!a.scope_.isNull);
}

unittest
{
    import std.algorithm : canFind;
    import std.exception : collectExceptionMsg;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.tools : allTools;

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id, ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    auto tools = allTools();
    auto asManu = Caller(company, manu), asAda = Caller(company, ada);
    string text(ref Caller c, string name, Json args) => tools.call(c, name, args).text;

    // A memory: saved, indexed, read, removed. Another person's "me" is their own.
    assert(text(asAda, "context_set", Json(["key": Json("build"), "value": Json("Use dub.\nNot make."), "summary": Json("How to build")])) == "Saved me/build");
    auto index = tools.call(asAda, "context_get", Json.emptyObject).value;
    assert(index["entries"].length == 1 && index["entries"][0]["key"] == "build" && index["entries"][0]["summary"] == "How to build");
    assert(tools.call(asAda, "context_get", Json(["key": Json("build")])).value["value"] == "Use dub.\nNot make.");
    assert(tools.call(asManu, "context_get", Json.emptyObject).value["entries"].length == 0);
    assert(text(asAda, "context_delete", Json(["key": Json("build")])) == "Deleted");
    assert(collectExceptionMsg(text(asAda, "context_get", Json(["key": Json("build")]))) == `No memory "build" in me. It has none.`);

    // An article: written, read, revised, found, archived.
    auto saved = tools.call(asAda, "kb_write", Json(["title": Json("SQLite checkpoints"), "body": Json("Checkpoint when idle."), "tags": Json([Json("db")])])).value;
    assert(saved["slug"] == "kb:sqlite-checkpoints" && saved["version"] == 1);
    assert(tools.call(asManu, "kb_write", Json(["slug": Json("kb:sqlite-checkpoints"), "body": Json("Checkpoint when idle, never mid-write."), "note": Json("sharper")])).value["version"] == 2);
    assert(tools.call(asManu, "kb_read", Json(["slug": Json("kb:sqlite-checkpoints")])).value["body"] == "Checkpoint when idle, never mid-write.");
    assert(tools.call(asManu, "kb_read", Json(["slug": Json("sqlite-checkpoints"), "version": Json(1)])).value["body"] == "Checkpoint when idle.");
    assert(tools.call(asManu, "kb_history", Json(["slug": Json("sqlite-checkpoints")])).value.length == 2);
    assert(tools.call(asManu, "search", Json(["query": Json("checkpoint"), "in": Json([Json("kb")])])).value.toString.canFind("sqlite-checkpoints"));
    assert(collectExceptionMsg(text(asManu, "search", Json(["in": Json([Json("vault")])])))
        == "Bad arguments for search: in.0: Invalid option: expected one of \"kb\"|\"conversations\"");
    assert(tools.call(asManu, "tags_list", Json(["scope": Json("kb")])).value.toString.canFind(`"db"`));

    // Declared expertise is what who_knows finds first.
    assert(text(asAda, "expertise_set", Json(["topics": Json([Json("sqlite"), Json("d")])])) == "Expertise: sqlite, d");
    assert(tools.call(asManu, "who_knows", Json(["topic": Json("sqlite")])).value.toString.canFind("ada"));
    assert(text(asAda, "expertise_set", Json(["topics": Json.emptyArray])) == "Expertise: (none)" && company.kb.expertiseOf(company.refer(ada)).length == 0);

    assert(text(asAda, "kb_archive", Json(["slug": Json("sqlite-checkpoints")])) == "Archived");
    assert(!tools.call(asManu, "search", Json(["query": Json("checkpoint")])).value.toString.canFind("sqlite-checkpoints"));
}

unittest
{
    import std.exception : collectExceptionMsg;

    import headcount.company : testCompany, testPosition;
    import headcount.company.org : Hire;
    import headcount.tools : allTools;

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    auto tools = allTools();
    auto asManu = Caller(company, manu), asAda = Caller(company, ada);
    Json criteria(string[2][] list...)
    {
        auto all = Json.emptyArray;
        foreach (c; list) all ~= Json(["id": Json(c[0]), "text": Json(c[1])]);
        return all;
    }

    // Guidance is a manager's to set; the company's record comes before its criteria, and a list replaces the one stored.
    assert(collectExceptionMsg(tools.call(asAda, "startup_guidance_set", Json.emptyObject)) == "Your position does not carry management rights for this. Ask your manager.");
    assert(collectExceptionMsg(tools.call(asManu, "startup_guidance_set", Json(["review_criteria": Json(["company": criteria(["tests", "Tests pass"])])])))
        == "Save the company startup guidance record (company name) before its review criteria.");
    assert(collectExceptionMsg(tools.call(asManu, "startup_guidance_set", Json(["company": Json(["name": Json("  "), "text": Json("x")]),
        "review_criteria": Json(["company": criteria(["Bad", " "]), "roles": Json([Json(["slug": Json("coder"), "criteria": criteria(["a", "x"], ["a", "y"])])])])])))
        == "Bad arguments for startup_guidance_set: company.name: Too small: expected string to have >=1 characters; review_criteria.company.0.id: Criterion id: lowercase letters, "
        ~ "digits and hyphens (max 40); review_criteria.company.0.text: Too small: expected string to have >=1 characters; review_criteria.roles.0.criteria: Criterion ids must be unique within the list");
    assert(collectExceptionMsg(tools.call(asManu, "startup_guidance_set", Json(["roles": Json([Json(["slug": Json("none"), "text": Json("x")])])]))).length);
    assert(tools.call(asManu, "startup_guidance_set", Json(["company": Json(["name": Json(" Acme "), "text": Json("Be brief.")]), "roles": Json([Json(["slug": Json("coder"), "text": Json("Write D.")])]),
        "review_criteria": Json(["company": criteria(["tests", " Tests pass "]), "roles": Json([Json(["slug": Json("coder"), "criteria": criteria(["style", "House style"])])])])])).value["saved"] == true);
    const guidance = company.kb.startupGuidance().get;
    auto stored = company.kb.reviewCriteria();
    assert(guidance.company_name == "Acme" && guidance.company_text == "Be brief." && company.org.position("coder").role_prompt == "Write D."
        && company.db.get("SELECT review_criteria FROM startup_guidance")["review_criteria"] == `[{"id":"tests","text":"Tests pass"}]` && stored.roles[0].criteria[0].id == "style");
    tools.call(asManu, "startup_guidance_set", Json(["review_criteria": Json(["company": Json.emptyArray])]));
    assert(company.kb.reviewCriteria().company.length == 0 && company.kb.startupGuidance().get.company_name == "Acme");
}

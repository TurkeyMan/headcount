/**
 * A search of articles, conversations and tickets together, by tags and text, made in bounded steps.
 *
 * Each call looks at no more than fifty of each kind, newest first, and for about a tenth of a second; what
 * it hands back says whether the search is complete and, if not, a continuation to carry on with. The counts
 * and tag overlaps are of that step alone. A continuation is good only for the same caller and filters, and
 * only while nothing has been written since: a search over a moving target starts again.
 */
module headcount.company.knowledgequery;

import core.time : Duration, MonoTime, msecs;
import std.algorithm : all, canFind, countUntil, filter, map, sort;
import std.array : array;
import std.conv : to;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.db : DB, found, ftsQuery, P;
import headcount.company : Company;
import headcount.company.tags : Tags;
import headcount.company.peerchats : reader, VISIBLE;
import headcount.company.types;

enum KnowledgeType : string
{
    articles = "articles",
    conversations = "conversations",
    tickets = "tickets",
}

private enum CANDIDATES = 50, DISPLAY_LIMIT = 200;

private struct Kind
{
    KnowledgeType type;
    string table;
    Entity entity;
    string fts; // its full-text index; none for tickets, which are matched by title and brief
    string projection, live;
}

private immutable Kind[] KINDS = [
    Kind(KnowledgeType.articles, "kb_articles", Entity.article, "kb_fts", "'kb:'||slug AS ref, title, updated_at, substr(body,1,160) AS snippet", "archived=0"),
    Kind(KnowledgeType.conversations, "conversations", Entity.conversation, "conv_fts", "'C-'||id AS ref, title, updated_at, substr(COALESCE(summary,agenda),1,160) AS snippet, status", "1=1"),
    Kind(KnowledgeType.tickets, "tickets", Entity.ticket, "", "'T-'||id AS ref, title, updated_at, substr(brief,1,160) AS snippet, status", "1=1"),
];

/// What a search asks for. No types means all three; types widen, tags and text narrow.
struct KnowledgeQuery
{
    KnowledgeType[] types;
    string[] tags;
    string query;
    string continuation;
}

final class KnowledgeSearch
{
    private Company company;
    private DB db;
    private immutable(ubyte)[] secret; // continuations are signed with it, and so die with this process
    private string identity;
    Duration budget = 100.msecs; /// about how long one step may look

    this(Company company)
    {
        import std.random : uniform;
        import std.uuid : randomUUID;

        this.company = company;
        db = company.db;
        auto key = new ubyte[32];
        foreach (ref b; key) b = uniform!ubyte;
        secret = key.idup;
        identity = randomUUID().toString();
    }

    private string sign(string payload) const
    {
        import std.digest : toHexString;
        import std.digest.hmac : hmac;
        import std.digest.sha : SHA256;
        import std.string : representation;
        import std.ascii : LetterCase;

        return payload.representation.hmac!SHA256(secret).toHexString!(LetterCase.lower).idup;
    }

    // What changes whenever anything is written, by this connection or another.
    private string revision()
    {
        return db.get("PRAGMA data_version")["data_version"].to!string ~ "," ~ db.get("SELECT total_changes() AS n")["n"].to!string;
    }

    Json search(StaffId by, KnowledgeQuery q)
    {
        import std.base64 : Base64URLNoPadding;
        import std.digest : toHexString;
        import std.digest.sha : sha256Of;
        import std.string : indexOf, strip;

        import headcount.wire : fromBase64Url;

        company.org.staff(by);
        auto kinds = KINDS.filter!(k => !q.types.length || q.types.canFind(k.type)).array;
        const tags = Tags.unique(q.tags);
        const query = q.query.strip, fts = ftsQuery(query);
        const key = sha256Of(Json([Json(identity), Json(by.value), Json(kinds.map!(k => Json(cast(string) k.type)).array), Json(tags.dup.sort.map!(t => Json(t)).array), Json(query)]).toString)
            .toHexString.idup;
        const at = revision();
        // Another person's cross-company chat is left out before anything is scanned or counted.
        string candidates(const Kind k) => k.type == KnowledgeType.conversations ? "conversations c WHERE " ~ VISIBLE : k.table ~ " WHERE 1=1";
        P[] bound(const Kind k) => k.type == KnowledgeType.conversations ? [reader(by)] : null;
        long[KnowledgeType] before = [KnowledgeType.articles: 0, KnowledgeType.conversations: 0, KnowledgeType.tickets: 0];
        if (q.continuation.length)
        {
            Json cursor;
            try
            {
                const dot = q.continuation.indexOf('.');
                if (dot < 0 || q.continuation[dot + 1 .. $] != sign(q.continuation[0 .. dot])) throw new Exception("Invalid signature");
                cursor = parseJsonString(cast(string) fromBase64Url(q.continuation[0 .. dot]));
            }
            catch (Exception) fail("Invalid Knowledge Base continuation. Start a new search.");
            if (cursor["key"].get!string != key) fail("Search filters changed. Start a new search.");
            if (cursor["revision"].get!string != at) fail("Knowledge changed during this search. Start a new search.");
            foreach (type; [KnowledgeType.articles, KnowledgeType.conversations, KnowledgeType.tickets]) before[type] = cursor["before"][cast(string) type].get!long;
        }
        else
            foreach (k; kinds) before[k.type] = db.get("SELECT COALESCE(MAX(id),0)+1 AS n FROM " ~ candidates(k), bound(k))["n"].get!long;

        auto result = Json.emptyObject, counts = Json.emptyObject;
        static struct Facet
        {
            string tag;
            long uses;
        }

        auto facets = tags.map!(t => Facet(t, 0)).array;
        const deadline = MonoTime.currTime + budget;
        long scanned;
        foreach (type; [KnowledgeType.articles, KnowledgeType.conversations, KnowledgeType.tickets])
        {
            result[cast(string) type] = Json.emptyArray;
            counts[cast(string) type] = 0;
        }
        foreach (k; kinds)
        {
            if (!before[k.type]) continue;
            long count;
            foreach (candidate; db.all("SELECT id FROM " ~ candidates(k) ~ " AND id<? ORDER BY id DESC LIMIT ?", bound(k), before[k.type], CANDIDATES))
            {
                if (scanned && MonoTime.currTime >= deadline) break;
                const id = candidate["id"].get!long;
                before[k.type] = id;
                scanned++;
                const select = "SELECT " ~ k.projection ~ " FROM " ~ k.table ~ " WHERE id=? AND " ~ k.live;
                Json row;
                if (!query.length) row = db.get(select, id);
                else if (!k.fts.length) row = db.get(select ~ " AND (title LIKE ? OR brief LIKE ?)", id, "%" ~ query ~ "%", "%" ~ query ~ "%");
                else if (!fts.length) continue;
                else row = db.get(select ~ " AND id IN (SELECT rowid FROM " ~ k.fts ~ " WHERE rowid=? AND " ~ k.fts ~ " MATCH ?)", id, id, fts);
                if (!row.found) continue;
                const carried = company.tags.of(company.refer(k.entity, id));
                if (!tags.all!(t => carried.canFind(t))) continue;
                row["tags"] = Json(carried.map!(t => Json(t)).array);
                result[cast(string) k.type] ~= row;
                count++;
                foreach (tag; carried)
                {
                    const known = facets.countUntil!(f => f.tag == tag);
                    if (known < 0) facets ~= Facet(tag, 1);
                    else facets[known].uses++;
                }
            }
            counts[cast(string) k.type] = count;
            if (!db.get("SELECT id FROM " ~ candidates(k) ~ " AND id<? LIMIT 1", bound(k), before[k.type]).found) before[k.type] = 0;
        }
        const complete = kinds.all!(k => before[k.type] == 0);
        if (revision() != at) fail("Knowledge changed during this search. Start a new search.");
        result["counts"] = counts;
        result["tags"] = Json(facets.map!(f => Json(["tag": Json(f.tag), "uses": Json(f.uses)])).array);
        result["complete"] = complete;
        result["scanned"] = scanned;
        if (complete) result["continuation"] = null;
        else
        {
            auto left = Json.emptyObject;
            foreach (type, id; before) left[cast(string) type] = id;
            const payload = Base64URLNoPadding.encode(cast(const(ubyte)[]) Json(["key": Json(key), "revision": Json(at), "before": left]).toString).idup;
            result["continuation"] = payload ~ "." ~ sign(payload);
        }
        result["display_limit"] = DISPLAY_LIMIT;
        result["candidate_limit"] = CANDIDATES;
        result["soft_budget_ms"] = budget.total!"msecs";
        return result;
    }
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.format : format;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    foreach (n; 0 .. 60) company.tickets.create(CreateTicket(by: manu, title: format("Ticket %02d", n), brief: Nullable!string(n % 2 ? "about the parser" : "about the store"), tags: n == 59 ? ["perf"] : null));
    auto knowledge = company.knowledgeSearch;
    knowledge.budget = 60_000.msecs; // a slow machine must not cut the steps this test counts

    // A step looks at fifty of a kind; the continuation carries on to the end, and the steps together find everything once.
    auto first = knowledge.search(manu, KnowledgeQuery([KnowledgeType.tickets], null, "parser"));
    assert(first["tickets"].length == 25 && first["counts"]["tickets"] == 25 && first["scanned"] == 50 && first["complete"] == false && first["tickets"][0]["ref"] == "T-60"
        && first["tickets"][0]["tags"][0] == "perf" && first["tickets"][0]["snippet"] == "about the parser" && first["tags"][0]["tag"] == "perf" && first["tags"][0]["uses"] == 1
        && first["articles"].length == 0 && first["candidate_limit"] == 50 && first["soft_budget_ms"] == 60_000, first.toString);
    auto second = knowledge.search(manu, KnowledgeQuery([KnowledgeType.tickets], null, "parser", first["continuation"].get!string));
    assert(second["tickets"].length == 5 && second["complete"] == true && second["continuation"].type == Json.Type.null_ && second["scanned"] == 10 && second["tickets"][4]["ref"] == "T-2");

    // Tags narrow, and say how often each was met in the step, those asked for first.
    auto tagged = knowledge.search(manu, KnowledgeQuery(null, ["#Perf"]));
    assert(tagged["tickets"].length == 1 && tagged["tags"].length == 1 && tagged["tags"][0]["uses"] == 1 && tagged["complete"] == false);
    assert(knowledge.search(manu, KnowledgeQuery(null, ["none"]))["tags"][0]["uses"] == 0);

    // A continuation is good for the same search only, and only while nothing has changed.
    const next = first["continuation"].get!string;
    assert(collectExceptionMsg(knowledge.search(manu, KnowledgeQuery([KnowledgeType.tickets], null, "store", next))) == "Search filters changed. Start a new search.");
    assert(collectExceptionMsg(knowledge.search(manu, KnowledgeQuery([KnowledgeType.tickets], null, "parser", next[0 .. $ - 1] ~ (next[$ - 1] == '0' ? "1" : "0"))))
        == "Invalid Knowledge Base continuation. Start a new search.");
    assert(collectExceptionMsg(knowledge.search(manu, KnowledgeQuery([KnowledgeType.tickets], null, "parser", "nonsense"))) == "Invalid Knowledge Base continuation. Start a new search.");
    // What carries this server's signature is decoded. Signed text of a length no continuation has is refused there, like any other that is not one.
    foreach (bad; ["x", "abcde", "!!"])
        assert(collectExceptionMsg(knowledge.search(manu, KnowledgeQuery([KnowledgeType.tickets], null, "parser", bad ~ "." ~ knowledge.sign(bad))))
            == "Invalid Knowledge Base continuation. Start a new search.", bad);
    assert(knowledge.search(manu, KnowledgeQuery([KnowledgeType.tickets], null, "parser", next))["tickets"].length == 5);
    company.tickets.create(CreateTicket(by: manu, title: "One more"));
    assert(collectExceptionMsg(knowledge.search(manu, KnowledgeQuery([KnowledgeType.tickets], null, "parser", next))) == "Knowledge changed during this search. Start a new search.");
}

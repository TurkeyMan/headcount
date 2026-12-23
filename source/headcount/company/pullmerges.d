/**
 * Pull requests seen merged, each told once.
 *
 * A pull request is merged by the server on someone's asking, or by anyone on its forge, where the host
 * comes to read of it. Either way one `pr.merged` event tells the owners and assignees of the tickets that
 * link it, and whoever watches those tickets, their projects or the event. It changes no ticket: a ticket is
 * completed by its signed-off heads being merged, which is the business of `ForgeWatch`.
 */
module headcount.company.pullmerges;

import std.algorithm : any, canFind, filter, map;
import std.array : array, join, replace;
import std.conv : to;
import std.string : toLower;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.company : Company;
import headcount.company.types;
import headcount.db : DB, found, now;

/// A pull request's merge.
struct PullMerge
{
    string repository; /// its number on the forge
    long number;
    string url, head;
    string commit; /// the commit the merge made on the base branch
    string base;
    string mergedAt; /// empty when the forge was not asked
    string mergedBy; /// who merged it as the forge names them, when it was read there. Theirs, not ours.
}

/// How a merge came to be known, and what to say of it.
struct MergeNews
{
    StaffId actor; /// who merged it through the server; none for one read of on the forge
    bool confirmed; /// the server made the merge or verified it for a signed-off ticket: told even of a pull request linked after it
    TicketId[] tickets; /// to tell besides the live tickets that link it
    Nullable!ProjectId project;
    string summary; /// in place of the usual one
    Json payload = Json.undefined; /// more for the event to carry
}

// The moment a timestamp names, in milliseconds since 1970; false when it names none.
private bool msOf(string iso, out long ms)
{
    import std.datetime.systime : SysTime;

    try
    {
        const t = SysTime.fromISOExtString(iso);
        ms = t.toUnixTime!long * 1000 + t.fracSecs.total!"msecs";
        return true;
    }
    catch (Exception) return false;
}

final class PullMerges
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// Remember when a linked pull request came to be watched, so that a merge made before then is told from one missed between readings.
    void watching(string repository, long number, long at)
    {
        db.run("INSERT OR IGNORE INTO forge_pr_watched (repo_id,pr_number,since) VALUES (?,?,?)", repository, number, at);
    }

    /// The pull requests a ticket's result names came into it now, and those it no longer names are forgotten.
    void resultChanged(TicketId ticket, string result)
    {
        string[] urls;
        foreach (forge; company.forges)
            foreach (url; forge.pullsIn(result))
                if (!urls.canFind(url.toLower)) urls ~= url.toLower;
        foreach (row; db.all("SELECT pr_url FROM ticket_result_prs WHERE ticket_id=?", ticket))
            if (!urls.canFind(row["pr_url"].get!string)) db.run("DELETE FROM ticket_result_prs WHERE ticket_id=? AND pr_url=?", ticket, row["pr_url"].get!string);
        foreach (url; urls) db.run("INSERT OR IGNORE INTO ticket_result_prs (ticket_id,pr_url,linked_at) VALUES (?,?,?)", ticket, url, now());
    }

    /*
     * The earliest sign that the pull request was linked to one of these tickets: its link coming into a
     * result, a code reference, a review naming it, or the host watching or first reading it, which also covers
     * links made before their times were kept. False when there is no sign at all.
     */
    private bool linkedSince(const PullMerge merge, const TicketId[] tickets, out long earliest)
    {
        const url = merge.url.toLower;
        bool any_;
        void take(long ms)
        {
            if (!any_ || ms < earliest) earliest = ms;
            any_ = true;
        }

        void takeStamp(Json stamp)
        {
            long ms;
            if (stamp.type == Json.Type.string && msOf(stamp.get!string, ms)) take(ms);
        }

        auto watched = db.get("SELECT since FROM forge_pr_watched WHERE repo_id=? AND pr_number=?", merge.repository, merge.number);
        if (watched.found) take(watched["since"].get!long);
        auto read = db.get("SELECT baselined_at FROM forge_pr_feedback_prs WHERE repo_id=? AND pr_number=?", merge.repository, merge.number);
        if (read.found) takeStamp(read["baselined_at"]);
        foreach (id; tickets)
        {
            foreach (row; db.all("SELECT added_at at FROM ticket_code_refs WHERE ticket_id=? AND lower(pr_url)=? UNION ALL SELECT linked_at at FROM ticket_result_prs WHERE ticket_id=? AND pr_url=?",
                    id, url, id, url)) takeStamp(row["at"]);
            foreach (round; db.all("SELECT created_at, packet_json FROM review_rounds WHERE ticket_id=?", id))
            {
                bool named;
                // A packet from before pull requests were named in them names none.
                try
                {
                    const packet = parseJsonString(round["packet_json"].get!string);
                    if (packet["prs"].type == Json.Type.array)
                        foreach (pr; packet["prs"]) named = named || (pr.type == Json.Type.string && pr.get!string.toLower == url);
                    if (packet["heads"].type == Json.Type.array)
                        foreach (head; packet["heads"])
                            named = named || (head.type == Json.Type.object && head["pr"].type == Json.Type.string && head["pr"].get!string.toLower == url);
                }
                catch (Exception) {}
                if (named) takeStamp(round["created_at"]);
            }
        }
        return any_;
    }

    /*
     * Whether a merge read of on the forge came after the pull request was linked. Having read it open settles
     * that. Otherwise the times do, in whole seconds, which is all a forge gives for a merge: one in the same
     * second as the earliest link counts as after it, a notice missed being worse than one too many.
     */
    private bool afterLink(const PullMerge merge, const TicketId[] tickets)
    {
        auto seen = db.get("SELECT state FROM forge_pr_feedback_prs WHERE repo_id=? AND pr_number=?", merge.repository, merge.number);
        if (seen.found && seen["state"] == Json("open")) return true;
        long merged, linked;
        if (!merge.mergedAt.length || !msOf(merge.mergedAt, merged) || !linkedSince(merge, tickets, linked)) return false;
        static long seconds(long ms) => ms >= 0 ? ms / 1000 : -((-ms + 999) / 1000);
        return seconds(merged) >= seconds(linked);
    }

    /**
     * Keep a pull request's merge and tell of it, once. A merge read of on the forge is told only if it was
     * made after the pull request was linked, so that linking an old one, or connecting an account again,
     * repeats nothing; such a merge is kept quietly. A confirmed merge is told even after that, but never
     * twice. Returns the event, when one was made.
     */
    Nullable!EventId record(const PullMerge merge, MergeNews news = MergeNews.init)
    {
        import headcount.company.events : Delivery, Emit;

        enum None = Nullable!EventId.init;
        return db.tx({
            auto recorded = db.get("SELECT event_id FROM forge_pr_merges WHERE repo_id=? AND pr_number=?", merge.repository, merge.number);
            if (recorded.found && recorded["event_id"].type == Json.Type.int_) return None;
            const url = merge.url.toLower;
            TicketId[] ids = news.tickets.dup;
            foreach (row; db.all("SELECT id FROM tickets WHERE status IN ('open','in_progress','blocked','review','signed_off') ORDER BY id"))
            {
                const id = TicketId(row["id"].get!long);
                if (!ids.canFind(id) && company.forgeFeed.linkedPulls(id).any!(pr => pr.toLower == url)) ids ~= id;
            }
            TicketId[] distinct;
            foreach (id; ids)
                if (!distinct.canFind(id)) distinct ~= id;
            const tickets = distinct.map!(id => company.tickets.get(id)).array;
            if (!recorded.found)
                db.run("INSERT INTO forge_pr_merges (repo_id,pr_number,url,head,merge_commit,recorded_at) VALUES (?,?,?,?,?,?)", merge.repository, merge.number, merge.url,
                    merge.head, merge.commit, now());
            if (!news.confirmed && !afterLink(merge, distinct)) return None;

            ProjectId[] projects;
            foreach (t; tickets)
                if (!t.project_id.isNull && !projects.canFind(t.project_id.get)) projects ~= t.project_id.get;
            if (!news.project.isNull && !projects.canFind(news.project.get)) projects ~= news.project.get;
            StaffId[] notify;
            foreach (t; tickets) notify ~= [t.owner_id.get(StaffId.init), t.assignee_id.get(StaffId.init)];
            // The event belongs to one ticket and one project: whoever watches the others it concerns is told as well.
            foreach (t; tickets.length ? tickets[1 .. $] : null)
                foreach (row; db.all("SELECT staff_id FROM subscriptions WHERE target_type='ticket' AND target=?", t.id.to!string)) notify ~= StaffId(row["staff_id"].get!long);
            foreach (other; projects.length ? projects[1 .. $] : null)
                foreach (row; db.all(`SELECT staff_id FROM subscriptions WHERE unassigned_only=0 AND ((target_type='project' AND target=? AND (project_id IS NULL OR project_id=?))
                        OR (target_type='event_type' AND target IN ('pr.merged','pr.*','*') AND project_id=?))`, other.to!string, other, other))
                    notify ~= StaffId(row["staff_id"].get!long);

            static string brief(string commit) => commit.length > 12 ? commit[0 .. 12] : commit;
            const where = tickets.length ? " Linked: " ~ tickets.map!(t => "T-" ~ t.id.to!string ~ " (" ~ (cast(string) t.status).replace("_", " ") ~ ")").join(", ") ~ "." : "";
            const summary = (news.summary.length ? news.summary : merge.url ~ " was merged on GitHub" ~ (merge.mergedBy.length ? " by @" ~ merge.mergedBy : "") ~ " at head "
                ~ brief(merge.head) ~ ". The base branch " ~ merge.base ~ " includes it as " ~ brief(merge.commit) ~ ".") ~ where;
            const served = news.actor != StaffId.init;
            auto payload = Json(["pr": Json(merge.url), "repository_id": Json(merge.repository), "number": Json(merge.number), "head": Json(merge.head), "commit": Json(merge.commit),
                "base": Json(merge.base), "source": Json(served ? "serve" : "github"), "tickets": Json(tickets.map!(t => Json(t.id.value)).array),
                "projects": Json(projects.map!(p => Json(p.value)).array)]);
            if (merge.mergedAt.length) payload["merged_at"] = merge.mergedAt;
            if (merge.mergedBy.length) payload["merged_by"] = merge.mergedBy;
            if (news.payload.type == Json.Type.object)
                foreach (string key, value; news.payload) payload[key] = value;
            const project = projects.length ? Nullable!ProjectId(projects[0]) : Nullable!ProjectId.init;
            const event = company.events.emit(Emit(type: "pr.merged", entity: tickets.length ? company.refer(tickets[0].id) : company.refer(project.get(ProjectId.init)),
                actor: news.actor, project_id: project, notify: notify, delivery: Delivery.batched, summary: summary,
                noticeBody: summary ~ (tickets.length ? " Ticket status is unchanged; a ticket completes when its signed-off heads merge." : ""), payload: payload));
            db.run("UPDATE forge_pr_merges SET event_id=? WHERE repo_id=? AND pr_number=?", event, merge.repository, merge.number);
            if (served)
                foreach (t; tickets) company.tickets.log(t.id, news.actor, "note", summary);
            return Nullable!EventId(event);
        });
    }
}

unittest
{
    import headcount.company : testCompany;
    import headcount.company.events : Watch;
    import headcount.company.org : Hire;
    import headcount.company.projects : DefineProject;
    import headcount.company.tickets : CreateTicket, TicketPatch;
    import headcount.forge : PullHead, PullState, TestForge;

    enum HEAD = "0123456789abcdef0123456789abcdef01234567", COMMIT = "89abcdef0123456789abcdef0123456789abcdef";
    enum OLD = "https://forge.test/store/pull/3", PR = "https://forge.test/store/pull/4";

    auto company = testCompany();
    scope (exit) company.close();
    auto forge = new TestForge;
    forge.pulls = [OLD: PullHead(HEAD, PullState.merged), PR: PullHead(HEAD, PullState.open)];
    company.forges = [forge];
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id, ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    const eve = company.org.hire(Hire(handle: "eve", kind: StaffKind.agent)).id;
    company.projects.define(DefineProject(by: manu, slug: "store", name: Nullable!string("Store")));
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Vacuum", assignee: "ada", project: "store"));
    const other = company.tickets.create(CreateTicket(by: manu, title: "Sweep", assignee: "ada"));
    long merges() => company.db.get("SELECT COUNT(*) n FROM events WHERE type='pr.merged'")["n"].get!long;

    // The links in a result are timed as they come into it, and forgotten as they leave it.
    company.tickets.update(ticket, ada, TicketPatch(result: Nullable!string("See " ~ OLD ~ " and " ~ PR)));
    assert(company.db.all("SELECT pr_url FROM ticket_result_prs WHERE ticket_id=? ORDER BY pr_url", ticket).map!(r => r["pr_url"].get!string).array == [OLD, PR]);
    company.tickets.update(ticket, ada, TicketPatch(result: Nullable!string("See " ~ PR)));
    assert(company.db.get("SELECT COUNT(*) n FROM ticket_result_prs WHERE ticket_id=?", ticket)["n"] == 1);

    // A merge older than the link is kept and told to nobody; one made since is told once, to the ticket's people.
    auto merges_ = company.pullMerges;
    assert(merges_.record(PullMerge("501", 3, OLD, HEAD, COMMIT, "main", "2020-01-01T00:00:00Z")).isNull && !merges());
    assert(company.db.get("SELECT event_id FROM forge_pr_merges WHERE pr_number=3")["event_id"].type == Json.Type.null_);
    company.events.subscribe(eve, Watch.ticket, other.to!string);
    company.tickets.update(other, ada, TicketPatch(result: Nullable!string(PR)));
    const told = merges_.record(PullMerge("501", 4, PR, HEAD, COMMIT, "main", "2999-01-01T00:00:00Z", "octo"));
    assert(!told.isNull && merges() == 1 && merges_.record(PullMerge("501", 4, PR, HEAD, COMMIT, "main", "2999-01-01T00:00:00Z"), MergeNews(confirmed: true)).isNull);
    auto event = company.db.get("SELECT summary, payload, entity_id FROM events WHERE id=?", told.get);
    assert(event["summary"] == PR ~ " was merged on GitHub by @octo at head 0123456789ab. The base branch main includes it as 89abcdef0123. Linked: T-1 (open), T-2 (open).");
    const payload = parseJsonString(event["payload"].get!string);
    assert(payload["source"] == "github" && payload["tickets"].length == 2 && payload["merged_by"] == "octo" && event["entity_id"] == ticket.value);
    assert(company.db.all("SELECT staff_id FROM notices WHERE event_id=? ORDER BY staff_id", told.get).map!(r => r["staff_id"].get!long).array == [manu.value, ada.value, eve.value]);

    // A confirmed merge is told although the quiet record came first, and then no more.
    assert(!merges_.record(PullMerge("501", 3, OLD, HEAD, COMMIT, "main"), MergeNews(actor: manu, confirmed: true, tickets: [ticket], summary: "@manu merged it.")).isNull);
    assert(merges() == 2 && merges_.record(PullMerge("501", 3, OLD, HEAD, COMMIT, "main"), MergeNews(confirmed: true)).isNull);
    assert(company.db.get("SELECT body FROM ticket_log WHERE ticket_id=? ORDER BY id DESC LIMIT 1", ticket)["body"] == "@manu merged it. Linked: T-1 (open).");
}

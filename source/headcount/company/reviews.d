/**
 * Review rounds: each request for independent review of a ticket fixes what is to be reviewed (the
 * packet), who reviews it and the criteria it is judged against, and later holds the verdict.
 *
 * A round's packet and criteria never change once requested. What can move under a standing verdict is
 * a pull request's head, when its author rebases without conflict; those moves are recorded and read
 * back here, so "the heads this review covers" is always the pinned heads with the recorded moves applied.
 */
module headcount.company.reviews;

import std.algorithm : canFind, count, filter, map;
import std.array : array, join, replace;
import std.conv : to;
import std.typecons : Nullable;

import vibe.data.json : deserializeJson, Json, parseJsonString;
import vibe.data.serialization : embedNullable, optional;

import headcount.company : Company;
import headcount.company.tickets : RoundCriterion;
import headcount.company.types;
import headcount.db : DB, found;

/// The head a pull request had when the round was requested, or has now.
struct PinnedHead
{
    string pr, head;
}

enum VerdictKind : string
{
    pass = "pass",
    changesRequested = "changes_requested",
}

enum FindingPriority : string
{
    p1 = "P1",
    p2 = "P2",
    p3 = "P3",
}

struct Finding
{
    FindingPriority priority;
    string location; /// one line
    string change; /// what must change
}

/// A reviewer's answer to one criterion of the round.
struct CriterionAnswer
{
    string id;
    bool met;
    @optional @embedNullable Nullable!string note;
}

struct Verdict
{
    VerdictKind verdict;
    string summary;
    Finding[] findings;
    string report;
    @optional CriterionAnswer[] criteria; /// verdicts recorded before rounds had criteria carry none

    /// The verdict as the requester is told it.
    string text(TicketId ticket, long round, const RoundCriterion[] snapshot) const
    {
        string[] lines = ["T-" ~ ticket.to!string ~ " review round " ~ round.to!string ~ ": " ~ (verdict == VerdictKind.pass ? "PASS" : "CHANGES REQUESTED") ~ " — " ~ summary];
        if (snapshot.length)
        {
            lines ~= ["", "Review criteria (" ~ criteria.count!(a => a.met).to!string ~ "/" ~ snapshot.length.to!string ~ " met)", ""];
            foreach (c; snapshot)
            {
                auto answers = criteria.filter!(a => a.id == c.id);
                const met = !answers.empty && answers.front.met;
                const note = answers.empty ? "" : answers.front.note.get("");
                lines ~= "- [" ~ (met ? "x" : " ") ~ "] " ~ c.id ~ (note.length ? " — " ~ note.replace("\r\n", "\n").replace("\n", "\n  ") : "");
            }
        }
        size_t n;
        foreach (priority; [FindingPriority.p1, FindingPriority.p2, FindingPriority.p3])
        {
            auto ranked = findings.filter!(f => f.priority == priority).array;
            if (!ranked.length) continue;
            lines ~= ["", cast(string) priority, ""];
            foreach (f; ranked) lines ~= (++n).to!string ~ ". [ ] " ~ f.location ~ " — " ~ f.change.replace("\r\n", "\n").replace("\n", "\n   ");
        }
        lines ~= ["", "[Full report](" ~ reportLink(ticket, round) ~ ") (review_get ticket=T-" ~ ticket.to!string ~ " round=" ~ round.to!string ~ ")"];
        return lines.join("\n");
    }
}

/// Where the web client reads a round's full report.
string reportLink(TicketId ticket, long round) => "/api/tickets/" ~ ticket.to!string ~ "/reviews/" ~ round.to!string ~ "/report";

/// One recorded move of pull request heads under a standing review.
struct Rebase
{
    struct Move
    {
        string pr, from, to;
    }

    EventId event;
    string by; /// "@handle"
    string at;
    Move[] moved;
    string note;
}

/// A round as stored.
struct Round
{
    EventId request_event_id;
    TicketId ticket_id;
    long round;
    StaffId requester_id, reviewer_id;
    ItemId item_id;
    string source_id; /// the fingerprint of the packet; a verdict must quote it
    string packet_json;
    Nullable!string result_json;
    Nullable!EventId result_event_id;
    string created_at;
    Nullable!string submitted_at, superseded_at, criteria_json;

    /// The criteria this round is judged against, as they stood when it was requested.
    RoundCriterion[] criteria() const
    {
        return criteria_json.get("").length ? deserializeJson!(RoundCriterion[])(parseJsonString(criteria_json.get)) : null;
    }

    Nullable!Verdict verdict() const
    {
        return result_json.isNull ? Nullable!Verdict.init : Nullable!Verdict(deserializeJson!Verdict(parseJsonString(result_json.get)));
    }
}

/// The pull request heads of a round: as pinned, each recorded move, and where they stand now.
struct Heads
{
    PinnedHead[] heads;
    Rebase[] rebases;
    PinnedHead[] current_heads;
}

/// A round as its readers see it.
struct ReviewView
{
    string ticket;
    long round;
    EventId request_event_id;
    string requester, reviewer; /// "@handle"
    ItemId check; /// the checklist item the verdict ticks
    string source_id;
    Json packet;
    RoundCriterion[] criteria;
    Nullable!Verdict result;
    @embedNullable Nullable!(PinnedHead[]) heads; /// absent when the packet names no pull request
    @embedNullable Nullable!(Rebase[]) rebases;
    @embedNullable Nullable!(PinnedHead[]) current_heads;
    string outcome; /// the verdict as text, or "pending"
    string report_link;
    string retention = "retained; no automatic expiry";
    bool superseded; /// a later request replaced this round
    Nullable!string submitted_at;
}

/// How a ticket was signed off, while that still stands.
struct SignOffView
{
    EventId eventId;
    string mode;
    @embedNullable Nullable!string reason;
    @embedNullable Nullable!(PinnedHead[]) heads;
    string by; /// "@handle"
    string at;
}

final class Reviews
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// Whether a ticket has had a review round.
    bool any(TicketId ticket)
    {
        return db.get("SELECT 1 FROM review_rounds WHERE ticket_id=? LIMIT 1", ticket).found;
    }

    /// One round of a ticket; the latest when no round is named.
    ReviewView get(TicketId ticket, Nullable!long round = Nullable!long.init)
    {
        company.tickets.get(ticket);
        auto row = round.isNull ? db.one!Round("SELECT * FROM review_rounds WHERE ticket_id=? ORDER BY round DESC LIMIT 1", ticket)
            : db.one!Round("SELECT * FROM review_rounds WHERE ticket_id=? AND round=?", ticket, round.get);
        if (row.isNull) fail("No structured review packet for this ticket/round. Legacy review findings remain in their linked chat.");
        const r = row.get;
        auto criteria = r.criteria;
        auto result = r.verdict;
        const latest = db.get("SELECT id FROM events WHERE type='review.requested' AND entity_type='ticket' AND entity_id=? ORDER BY id DESC LIMIT 1", ticket);
        ReviewView v = {
            ticket: "T-" ~ r.ticket_id.to!string, round: r.round, request_event_id: r.request_event_id,
            requester: "@" ~ company.org.staff(r.requester_id).handle, reviewer: "@" ~ company.org.staff(r.reviewer_id).handle, check: r.item_id,
            source_id: r.source_id, packet: parseJsonString(r.packet_json), criteria: criteria, result: result,
            outcome: result.isNull ? "pending" : result.get.text(ticket, r.round, criteria), report_link: reportLink(ticket, r.round),
            superseded: !r.superseded_at.isNull || !latest.found || latest["id"].get!long != r.request_event_id.value, submitted_at: r.submitted_at,
        };
        auto heads = headsOf(r);
        if (heads.heads.length)
        {
            v.heads = heads.heads;
            v.rebases = heads.rebases;
            v.current_heads = heads.current_heads;
        }
        return v;
    }

    /// A round's pull request heads; all empty when its packet names none.
    Heads headsOf(const Round r)
    {
        Heads h;
        const pinned = parseJsonString(r.packet_json)["heads"];
        if (pinned.type != Json.Type.array || !pinned.length) return h;
        h.heads = deserializeJson!(PinnedHead[])(pinned);
        h.current_heads = h.heads.dup;
        foreach (e; db.all("SELECT id,actor_id,payload,created_at FROM events WHERE type='review.rebased' AND entity_type='ticket' AND entity_id=? ORDER BY id", r.ticket_id))
        {
            const payload = parseJsonString(e["payload"].get!string);
            if (payload["request_event_id"].type != Json.Type.int_ || payload["request_event_id"].get!long != r.request_event_id.value) continue;
            auto moved = deserializeJson!(Rebase.Move[])(payload["moved"]);
            h.rebases ~= Rebase(EventId(e["id"].get!long), "@" ~ company.org.staff(StaffId(e["actor_id"].get!long)).handle, e["created_at"].get!string, moved,
                payload["note"].type == Json.Type.string ? payload["note"].get!string : "");
            foreach (m; moved)
            {
                bool known;
                foreach (ref head; h.current_heads)
                    if (head.pr == m.pr)
                    {
                        head.head = m.to;
                        known = true;
                    }
                if (!known) h.current_heads ~= PinnedHead(m.pr, m.to);
            }
        }
        return h;
    }

    /**
     * How a ticket was signed off: null unless it is signed off now, or was when it landed. The heads are
     * those the approving review covers now, after any recorded rebase.
     */
    Nullable!SignOffView signOff(TicketId ticket)
    {
        const t = company.tickets.get(ticket);
        if (t.status != TicketStatus.signedOff && t.status != TicketStatus.done) return Nullable!SignOffView.init;
        if (t.status == TicketStatus.done)
        {
            const landed = db.get("SELECT json_extract(payload, '$.from') previous FROM events WHERE entity_type='ticket' AND entity_id=? AND type='ticket.landed'
                ORDER BY id DESC LIMIT 1", ticket);
            if (!landed.found || landed["previous"].type != Json.Type.string || landed["previous"].get!string != "signed_off") return Nullable!SignOffView.init;
        }
        const event = db.get("SELECT id, actor_id, created_at, payload FROM events WHERE entity_type='ticket' AND entity_id=? AND type='ticket.signed_off'
            ORDER BY id DESC LIMIT 1", ticket);
        if (!event.found) return Nullable!SignOffView.init;
        const evidence = parseJsonString(event["payload"].get!string)["signoff"];
        SignOffView v = {eventId: EventId(event["id"].get!long), mode: evidence["mode"].type == Json.Type.string ? evidence["mode"].get!string : "",
            by: company.org.handleOf(Nullable!StaffId(StaffId(event["actor_id"].get!long))), at: event["created_at"].get!string};
        if (evidence["reason"].type == Json.Type.string) v.reason = evidence["reason"].get!string;
        if (evidence["heads"].type == Json.Type.array) v.heads = deserializeJson!(PinnedHead[])(evidence["heads"]);
        if (evidence["review_event_id"].type == Json.Type.int_)
        {
            auto round = db.one!Round("SELECT * FROM review_rounds WHERE result_event_id=?", evidence["review_event_id"].get!long);
            if (!round.isNull)
            {
                auto now = headsOf(round.get).current_heads;
                v.heads = now.length ? Nullable!(PinnedHead[])(now) : Nullable!(PinnedHead[]).init;
            }
        }
        return Nullable!SignOffView(v);
    }
}

unittest
{
    import std.exception : collectExceptionMsg;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;
    import headcount.db : now;

    auto company = testCompany();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id, rev = company.org.hire(Hire(handle: "rev", kind: StaffKind.agent)).id;
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Fix it", assignee: "ada"));
    assert(!company.reviews.any(ticket) && company.reviews.signOff(ticket).isNull);
    assert(collectExceptionMsg(company.reviews.get(ticket)) == "No structured review packet for this ticket/round. Legacy review findings remain in their linked chat.");

    // A requested round, as the request records it.
    long event(string type, StaffId actor, string payload)
    {
        return company.db.insert("INSERT INTO events (type,entity_type,entity_id,actor_id,summary,payload,created_at) VALUES (?,'ticket',?,?,'',?,?)", type, ticket, actor, payload, now());
    }

    const item = company.db.insert("INSERT INTO items (owner_type,owner_id,kind,text,state,reviewer_id,created_by,created_at,updated_at) VALUES ('ticket',?,'check','Review','open',?,?,?,?)",
        ticket, rev, manu, now(), now());
    const requested = event("review.requested", ada, "{}");
    company.db.run("INSERT INTO review_rounds (request_event_id,ticket_id,round,requester_id,reviewer_id,item_id,source_id,packet_json,created_at,criteria_json) VALUES (?,?,1,?,?,?,'abc',?,?,?)",
        requested, ticket, ada, rev, item, `{"prs":["https://github.com/acme/app/pull/4"],"heads":[{"pr":"https://github.com/acme/app/pull/4","head":"aaa"}]}`, now(),
        `[{"id":"tests","text":"Has tests","scope":"company"}]`);
    auto pending = company.reviews.get(ticket);
    assert(company.reviews.any(ticket) && pending.round == 1 && pending.requester == "@ada" && pending.reviewer == "@rev" && pending.outcome == "pending" && !pending.superseded
        && pending.criteria[0].scope_ == "company" && pending.heads.get == [PinnedHead("https://github.com/acme/app/pull/4", "aaa")] && pending.current_heads.get[0].head == "aaa"
        && pending.report_link == "/api/tickets/1/reviews/1/report" && pending.result.isNull);

    // The verdict, then a rebase that moves the head under it.
    const verdict = event("review.completed", rev, "{}");
    company.db.run("UPDATE review_rounds SET result_json=?, result_event_id=?, submitted_at=? WHERE request_event_id=?",
        `{"verdict":"pass","summary":"Good","findings":[{"priority":"P3","location":"a.d:3","change":"Rename\nit"}],"report":"Long report","criteria":[{"id":"tests","met":true,"note":"seen"}]}`,
        verdict, now(), requested);
    event("review.rebased", ada, `{"request_event_id":` ~ requested.to!string ~ `,"moved":[{"pr":"https://github.com/acme/app/pull/4","from":"aaa","to":"bbb"}],"note":"no conflicts"}`);
    auto passed = company.reviews.get(ticket, Nullable!long(1));
    assert(passed.outcome == "T-1 review round 1: PASS — Good\n\nReview criteria (1/1 met)\n\n- [x] tests — seen\n\nP3\n\n1. [ ] a.d:3 — Rename\n   it\n\n"
        ~ "[Full report](/api/tickets/1/reviews/1/report) (review_get ticket=T-1 round=1)", passed.outcome);
    assert(passed.current_heads.get[0].head == "bbb" && passed.heads.get[0].head == "aaa" && passed.rebases.get[0].by == "@ada" && passed.rebases.get[0].note == "no conflicts");

    // Signed off on that review: the heads are where the pull request stands now.
    company.db.run("UPDATE tickets SET status='signed_off' WHERE id=?", ticket);
    event("ticket.signed_off", rev, `{"signoff":{"mode":"review","review_event_id":` ~ verdict.to!string ~ `,"heads":[{"pr":"https://github.com/acme/app/pull/4","head":"aaa"}]}}`);
    const signed = company.reviews.signOff(ticket).get;
    assert(signed.mode == "review" && signed.by == "@rev" && signed.heads.get[0].head == "bbb" && signed.reason.isNull);

    // A later request supersedes the round.
    event("review.requested", ada, "{}");
    assert(company.reviews.get(ticket).superseded);
}

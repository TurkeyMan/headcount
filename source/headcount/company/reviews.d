/**
 * Review rounds: each request for independent review of a ticket fixes what is to be reviewed (the
 * packet), who reviews it and the criteria it is judged against, and later holds the verdict.
 *
 * A round's packet and criteria never change once requested. What can move under a standing verdict is
 * a pull request's head, when its author rebases without conflict; those moves are recorded and read
 * back here, so "the heads this review covers" is always the pinned heads with the recorded moves applied.
 */
module headcount.company.reviews;

import std.algorithm : any, canFind, count, countUntil, filter, map;
import std.array : array, join, replace;
import std.conv : to;
import std.typecons : Nullable;

import vibe.data.json : deserializeJson, Json, parseJsonString, serializeToJsonString;
import vibe.data.serialization : embedNullable, optional;

import headcount.company : Company;
import headcount.company.tickets : RoundCriterion, Signoff, SignoffMode;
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

    /// What is wrong with the verdict's fields, each as "field: problem"; empty when they are sound. Its texts are trimmed.
    string[] check()
    {
        import std.regex : ctRegex, matchFirst;
        import std.string : strip;

        string[] issues;
        void sized(ref string text, string field, size_t most, bool oneLine = false)
        {
            text = text.strip;
            if (!text.length) issues ~= field ~ ": Too small: expected string to have >=1 characters";
            else if (text.jsLength > most) issues ~= field ~ ": Too big: expected string to have <=" ~ most.to!string ~ " characters";
            if (oneLine && !text.matchFirst(ctRegex!`[\r\n]`).empty) issues ~= field ~ ": Use one line";
        }

        sized(summary, "summary", 160, true);
        if (findings.length > 100) issues ~= "findings: Too big: expected array to have <=100 items";
        foreach (i, ref f; findings)
        {
            sized(f.location, "findings." ~ i.to!string ~ ".location", 160, true);
            sized(f.change, "findings." ~ i.to!string ~ ".change", 2000);
        }
        sized(report, "report", 64_000);
        if (criteria.length > 100) issues ~= "criteria: Too big: expected array to have <=100 items";
        foreach (i, ref c; criteria)
        {
            c.id = c.id.strip;
            if (!c.id.length) issues ~= "criteria." ~ i.to!string ~ ".id: Too small: expected string to have >=1 characters";
            if (!c.note.isNull)
            {
                c.note = c.note.get.strip;
                if (c.note.get.jsLength > 2000) issues ~= "criteria." ~ i.to!string ~ ".note: Too big: expected string to have <=2000 characters";
            }
        }
        return issues;
    }

    /// What is wrong with the verdict as a whole: a pass with blocking findings, a request for changes that names none.
    string[] contradictions() const
    {
        string[] issues;
        const passes = verdict == VerdictKind.pass;
        if (!passes && !findings.length && !criteria.canFind!(c => !c.met)) issues ~= "Changes requested needs actionable findings or an unmet criterion";
        if (passes && findings.canFind!(f => f.priority != FindingPriority.p3)) issues ~= "PASS cannot contain blocking P1/P2 findings";
        if (passes && criteria.canFind!(c => !c.met)) issues ~= "PASS requires every review criterion met; an unmet criterion counts as a P2 finding";
        if (criteria.canFind!(c => !c.met && !c.note.get("").length)) issues ~= "Give a note saying what must change for each unmet criterion";
        return issues;
    }

    /// The verdict as a round stores it: its fields in a fixed order, so that the same verdict is always the same text.
    string stored() const
    {
        return `{"verdict":` ~ quoted(cast(string) verdict) ~ `,"summary":` ~ quoted(summary) ~ `,"findings":` ~ storedFindings ~ `,"report":` ~ quoted(report) ~ `,"criteria":`
            ~ storedCriteria ~ "}";
    }

    private string storedFindings() const
    {
        return "[" ~ findings.map!(f => `{"priority":` ~ quoted(cast(string) f.priority) ~ `,"location":` ~ quoted(f.location) ~ `,"change":` ~ quoted(f.change) ~ "}").join(",") ~ "]";
    }

    private string storedCriteria() const
    {
        return "[" ~ criteria.map!(c => `{"id":` ~ quoted(c.id) ~ `,"met":` ~ (c.met ? "true" : "false") ~ (c.note.isNull ? "" : `,"note":` ~ quoted(c.note.get)) ~ "}").join(",") ~ "]";
    }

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

/// The pool fresh reviewers are hired from, and how many open reviews one reviewer may hold before another is found.
enum REVIEW_POOL = "reviewer", REVIEW_CAPACITY = 3;

/// What a round reviews, as its requester names it. Pull request links are enough; work with no pull request names an exact commit or a kept artifact.
struct Packet
{
    Nullable!string commit, branch, artifact, artifact_sha256;
    string[] prs;
    Nullable!string brief;

    /// What is wrong with the packet, each as "field: problem"; empty when it is sound. The texts held in it are trimmed.
    string[] check()
    {
        import std.regex : ctRegex, matchFirst;
        import std.string : strip;

        string[] issues;
        void pattern(Nullable!string value, string field, string expression, bool matches)
        {
            if (!value.isNull && !matches) issues ~= field ~ ": Invalid string: must match pattern " ~ expression;
        }

        pattern(commit, "commit", `/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/`, !commit.get("").matchFirst(ctRegex!`^(?:[a-f0-9]{40}|[a-f0-9]{64})$`).empty);
        if (!branch.isNull)
        {
            branch = branch.get.strip;
            if (!branch.get.length) issues ~= "branch: Too small: expected string to have >=1 characters";
            else if (branch.get.jsLength > 160) issues ~= "branch: Too big: expected string to have <=160 characters";
            if (!branch.get.matchFirst(ctRegex!`[\r\n]`).empty) issues ~= "branch: Use one line";
        }
        pattern(artifact, "artifact", `/^V-[1-9]\d*$/`, !artifact.get("").matchFirst(ctRegex!`^V-[1-9]\d*$`).empty);
        pattern(artifact_sha256, "artifact_sha256", `/^[a-f0-9]{64}$/`, !artifact_sha256.get("").matchFirst(ctRegex!`^[a-f0-9]{64}$`).empty);
        if (prs.length > 20) issues ~= "prs: Too big: expected array to have <=20 items";
        foreach (i, link; prs)
        {
            if (link.matchFirst(ctRegex!`^[A-Za-z][A-Za-z0-9+.-]*:\S+$`).empty) issues ~= "prs." ~ i.to!string ~ ": Invalid URL";
            if (link.matchFirst(ctRegex!`^https?://`).empty) issues ~= "prs." ~ i.to!string ~ ": Use HTTP(S) PR references";
        }
        if (!brief.isNull)
        {
            brief = brief.get.strip;
            if (brief.get.jsLength > 8000) issues ~= "brief: Too big: expected string to have <=8000 characters";
        }
        // The packet as a whole is judged as well, whatever its fields had wrong with them.
        if (!commit.get("").length && !(artifact.get("").length && artifact_sha256.get("").length) && !prs.length)
            issues ~= "(root): Provide PR link(s), or for work with no PR an exact commit or artifact ID plus SHA-256";
        if (!artifact.get("").length != !artifact_sha256.get("").length) issues ~= "(root): Artifact ID and SHA-256 must be supplied together";
        // Links mixed with a commit or an artifact would go unpinned, and the round's CI would wait for ever.
        if (prs.length && (commit.get("").length || branch.get("").length || artifact.get("").length || artifact_sha256.get("").length))
            issues ~= "(root): For PR review, send only packet.prs. The harness pins each head. Omit commit, branch, artifact and artifact_sha256.";
        return issues;
    }
}

/// A packet as a round stores it, and the fingerprint a verdict must quote.
struct Source
{
    string json, id;
}

// A text as JavaScript writes it in JSON.
private string quoted(string text)
{
    import std.array : appender;
    import std.format : format;

    auto o = appender!string;
    o ~= '"';
    foreach (char c; text)
        switch (c)
        {
        case '"': o ~= `\"`; break;
        case '\\': o ~= `\\`; break;
        case '\b': o ~= `\b`; break;
        case '\f': o ~= `\f`; break;
        case '\n': o ~= `\n`; break;
        case '\r': o ~= `\r`; break;
        case '\t': o ~= `\t`; break;
        default:
            if (c < 0x20) o ~= format(`\u%04x`, c);
            else o ~= c;
        }
    o ~= '"';
    return o[];
}

/**
 * The stored form of a packet. The order of its fields is fixed and one left out is absent, so the same
 * packet always has the same fingerprint, whatever order its fields were sent in.
 */
Source identity(const Packet p, const PinnedHead[] heads = null)
{
    import std.digest.sha : LetterCase, sha256Of, toHexString;

    string[] fields;
    if (!p.commit.isNull) fields ~= `"commit":` ~ quoted(p.commit.get);
    if (!p.branch.isNull) fields ~= `"branch":` ~ quoted(p.branch.get);
    if (!p.artifact.isNull) fields ~= `"artifact":` ~ quoted(p.artifact.get);
    if (!p.artifact_sha256.isNull) fields ~= `"artifact_sha256":` ~ quoted(p.artifact_sha256.get);
    fields ~= `"prs":[` ~ p.prs.map!(u => quoted(u)).join(",") ~ "]";
    if (heads.length) fields ~= `"heads":[` ~ heads.map!(h => `{"pr":` ~ quoted(h.pr) ~ `,"head":` ~ quoted(h.head) ~ "}").join(",") ~ "]";
    if (p.brief.get("").length) fields ~= `"brief":` ~ quoted(p.brief.get);
    const json = "{" ~ fields.join(",") ~ "}";
    return Source(json, toHexString!(LetterCase.lower)(sha256Of(json)).idup);
}

/// The criteria of a round as the reviewer's checklist; empty when the round has none.
string checklist(const RoundCriterion[] criteria)
{
    import std.range : enumerate;
    import std.regex : ctRegex, replaceAll;

    return criteria.enumerate.map!(c => (c.index + 1).to!string ~ ". [ ] `" ~ c.value.id ~ "` (" ~ c.value.scope_ ~ "): " ~ c.value.text.replaceAll(ctRegex!`\r?\n`, "\n   ")).join("\n");
}

/// Why a verdict's answers do not match the criteria of its round, each of which is answered once and by id; null when they do.
string criteriaProblem(const RoundCriterion[] snapshot, const CriterionAnswer[] answers)
{
    string[] seen, twice;
    foreach (a; answers)
    {
        if (seen.canFind(a.id)) twice ~= a.id;
        else seen ~= a.id;
    }
    const unknown = answers.filter!(a => !snapshot.canFind!(c => c.id == a.id)).map!(a => a.id).array;
    const missing = snapshot.filter!(c => !seen.canFind(c.id)).map!(c => c.id).array;
    string[] parts;
    if (missing.length) parts ~= "unanswered: " ~ missing.join(", ");
    if (unknown.length) parts ~= "not in this round: " ~ unknown.join(", ");
    if (twice.length) parts ~= "answered twice: " ~ twice.join(", ");
    return parts.length ? "This round's review criteria must each be answered once by id (" ~ parts.join("; ") ~ "). review_get lists them." : null;
}

/// A rebase recorded under a standing review.
struct Rebased
{
    EventId recorded;
    long round;
    Rebase.Move[] moved;
    string note, next;
}

/// What reading pull request heads is for, as a refusal words it.
enum HeadsFor : string
{
    review = "review",
    rebase = "rebase",
    signOff = "sign-off",
}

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
    @embedNullable Nullable!string signoff_status; /// the disposition of this round's PASS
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
        if (!result.isNull && result.get.verdict == VerdictKind.pass)
            v.signoff_status = disposition(r, v.superseded);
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

    // ── asking for a review ──

    /**
     * Do something with the head of each pull request, as its forge has it now. A pull request in a repository
     * the company links is read by the host through the company's forge account, which is waited for outside
     * any transaction; any other is read here and now. Then, in one transaction, the links are looked at again
     * and `commit` is given the heads. A link no forge knows, a pull request that is not open and one that
     * cannot be read are each refused with one clear message.
     */
    private Awaited!T pinned(T)(const string[] prs, HeadsFor purpose, StaffId by, TicketId ticketId, Nullable!SessionId session, T delegate(PinnedHead[]) commit)
    {
        import headcount.forge : ForgeError, PullHead, PullState;

        if (!prs.length) return Awaited!T(db.tx(() => commit(null)));
        const bad = prs.filter!(u => company.forgeOf(u) is null).array;
        if (bad.length)
            fail("Not a " ~ company.forges.map!(f => f.label).join(" or ") ~ " pull request URL: " ~ bad.join(", ") ~ ". Use " ~ company.forges.map!(f => f.pullForm).join(" or ")
                    ~ ", or give an exact commit.");
        string[] each;
        foreach (pr; prs)
            if (!each.canFind(pr)) each ~= pr;
        const project = company.tickets.get(ticketId).project_id;
        auto read = db.tx(() => company.forgeArtifacts.heads(by, each, project, session));
        // A review is of what the author last wrote, so it waits for an edit that is still queued.
        if (read !is null && purpose == HeadsFor.review) read.awaitEdits();
        PullHead[string] local;
        foreach (pr; each)
        {
            if (read !is null && read.covers(pr)) continue;
            try local[pr] = company.forgeOf(pr).pullHead(pr);
            catch (ForgeError e)
            {
                if (read !is null) read.retire();
                fail("Could not read the head of " ~ pr ~ ": " ~ e.msg ~ ". " ~ (purpose == HeadsFor.review ? "Retry, or give the exact commit in the packet." : "Retry shortly."));
            }
        }
        Nullable!T finish()
        {
            return db.tx({
                if (company.tickets.get(ticketId).project_id != project) fail("Ticket project changed during the PR read. Retry.");
                PullHead[string] linked;
                if (read !is null && (!read.edited() || !read.poll(linked))) return Nullable!T.init;
                PinnedHead[] heads;
                foreach (pr; each)
                {
                    const found = pr in linked ? linked[pr] : local[pr];
                    if (found.state != PullState.open) fail(pr ~ " is " ~ cast(string) found.state ~ "; " ~ cast(string) purpose ~ " requires an open PR.");
                    heads ~= PinnedHead(pr, found.head);
                }
                return Nullable!T(commit(heads));
            });
        }

        if (read is null) return Awaited!T(finish().get);
        return Awaited!T(&finish, &read.retire, read.within);
    }

    /**
     * Ask for a review of a ticket. The reviewer is chosen, not named: whoever already reviews this ticket,
     * else a live reviewer of a related ticket, else one whose reviews share the most tags with it and who has
     * room, else a fresh worker from the reviewer pool. The ticket goes to review with its review check open,
     * and its assignee stays. With a packet the round is a structured one and the reviewer answers with one
     * verdict; without, the findings go in one review conversation per ticket. Returns what happened, in words.
     */
    Awaited!string request(StaffId by, TicketId ticketId, string note = null, Nullable!Packet packet = Nullable!Packet.init, Nullable!SessionId session = Nullable!SessionId.init)
    {
        import std.file : exists;
        import std.path : buildPath;
        import std.string : strip;
        import headcount.agent : WakeCause;
        import headcount.company.conversations : OpenConversation;
        import headcount.company.events : BROADCAST_TYPE, Emit;
        import headcount.company.sessions : Queue;
        import headcount.company.startup : entry, Entry;
        import headcount.company.tickets : TicketPatch;
        import headcount.db : now;

        note = note.strip;
        Nullable!Packet parsed;
        if (!packet.isNull)
        {
            Packet p = packet.get;
            p.brief = [p.brief.get("").strip, note].filter!(t => t.length).join("\n\n");
            if (!p.brief.get.length) p.brief.nullify();
            const issues = p.check();
            if (issues.length) fail("Bad review packet: " ~ issues.join("; "));
            parsed = p;
        }
        // A packet of pull request links alone is pinned to each head as read now, before the transaction: a forge is slow.
        const string[] prs = !parsed.isNull && parsed.get.commit.isNull && parsed.get.artifact.isNull ? parsed.get.prs : null;
        void mayAsk(const Ticket t, const Staff me)
        {
            if (Nullable!StaffId(by) != t.assignee_id && Nullable!StaffId(by) != t.owner_id && !company.org.canManage(me))
                fail("Only the assignee or owner of T-" ~ t.id.to!string ~ " (or a manager) can ask for its review.");
        }

        // Nobody else has the forge read for them.
        if (prs.length) mayAsk(company.tickets.get(ticketId), company.org.staff(by));

        return pinned!string(prs, HeadsFor.review, by, ticketId, session, (PinnedHead[] heads) {
            const t = company.tickets.get(ticketId), me = company.org.staff(by);
            const name = "T-" ~ t.id.to!string;
            Nullable!Source source;
            if (!parsed.isNull) source = identity(parsed.get, heads);
            if (!parsed.isNull && !parsed.get.artifact.isNull)
            {
                auto kept = db.get("SELECT rel_path FROM vault WHERE id=?", parsed.get.artifact.get[2 .. $].to!long);
                if (!kept.found) fail("No such vault item: " ~ parsed.get.artifact.get);
                if (!exists(buildPath(company.context.vaultDir, kept["rel_path"].get!string))) fail("Review artifact is not accessible in the vault.");
            }
            if (closed(t.status)) fail(name ~ " is " ~ cast(string) t.status ~ "; there is nothing to review. Ask the owner to reopen it.");
            mayAsk(t, me);
            // Said before a reviewer spends a round on it: a pass covers the pull requests it names, and the ticket would wait for good.
            if (const others = !parsed.isNull && isGated(t) ? notAmong(t, heads.map!(h => h.pr).array) : null)
                fail(name ~ " also records " ~ others.join(", ") ~ ", which this packet does not name, so a PASS could not sign it off. Name " ~ (others.length > 1 ? "them" : "it")
                        ~ " in packet.prs if this ticket's work is there. Otherwise remove " ~ (others.length > 1 ? "them" : "it") ~ " from the ticket's code references (code_ref_remove) or its result.");
            auto blocking = company.tickets.itemsOf(company.refer(t.id)).filter!(i => i.state == ItemState.open && i.reviewer_id.isNull).array;
            if (blocking.length)
                fail(name ~ " has open items: " ~ blocking.map!(i => "#" ~ i.id.to!string ~ " " ~ i.text).join("; ")
                        ~ ". Mark each done (with its outcome) or strike it (with the reason) before asking for review.");
            auto item = db.one!Item("SELECT * FROM items WHERE owner_type='ticket' AND owner_id=? AND reviewer_id IS NOT NULL AND state<>'struck' ORDER BY id DESC LIMIT 1", t.id);
            enum IMMUTABLE = "This pending round has an immutable packet. Enter rework before requesting a different source; use review_get for its packet.";
            if (!item.isNull && source.isNull && db.get("SELECT 1 FROM review_rounds WHERE item_id=? LIMIT 1", item.get.id).found)
                fail("This check uses structured reviews. Supply its source packet; review_get shows the previous packet.");
            const awaited = !item.isNull && t.status == TicketStatus.review && item.get.state == ItemState.open && !item.get.outcome.get("").length;
            if (awaited)
            {
                auto pending = db.one!Round("SELECT * FROM review_rounds WHERE item_id=? ORDER BY round DESC LIMIT 1", item.get.id);
                if (!pending.isNull && pending.get.superseded_at.isNull && pending.get.result_json.isNull && (source.isNull || source.get.id != pending.get.source_id)) fail(IMMUTABLE);
            }

            Nullable!Staff chosen;
            string how;
            string[] skipped;
            if (!item.isNull)
            {
                chosen = company.org.staff(item.get.reviewer_id.get);
                const reviewer = chosen.get;
                const reason = ineligible(reviewer, t, by, true);
                if (reason.length)
                    fail(name ~ "'s reviewer @" ~ reviewer.handle ~ " is unavailable: " ~ reason ~ ". Ask the owner to resolve the review assignment; no new round was created.");
                // Asking again while the reviewer has not answered must not replace the round they are on. Rework, or a verdict, makes the next request a new round.
                if (awaited && reviewer.status == StaffStatus.active && !company.sessions.active(reviewer.id).isNull)
                {
                    auto last = db.get("SELECT id,payload FROM events WHERE type='review.requested' AND entity_type='ticket' AND entity_id=? ORDER BY id DESC LIMIT 1", t.id);
                    if (last.found)
                    {
                        const prior = parseJsonString(last["payload"].get!string);
                        auto structured = db.one!Round("SELECT * FROM review_rounds WHERE request_event_id=?", last["id"].get!long);
                        if (!structured.isNull && prior["round"].type == Json.Type.int_ && prior["round"].get!long == structured.get.round && structured.get.superseded_at.isNull)
                        {
                            if (source.isNull || source.get.id != structured.get.source_id) fail(IMMUTABLE);
                            return "Review round " ~ structured.get.round.to!string ~ " of " ~ name ~ " is already pending with @" ~ reviewer.handle ~ "; source "
                                ~ structured.get.source_id ~ ". Use review_get; no new round created.";
                        }
                        if (structured.isNull && !source.isNull) fail("A legacy round is pending. Enter rework before switching to a structured packet.");
                        if (structured.isNull && prior["reviewer"].type == Json.Type.int_ && prior["reviewer"].get!long == reviewer.id.value)
                            return "Review round " ~ prior["round"].get!long.to!string ~ " of " ~ name ~ " is already pending with @" ~ reviewer.handle ~ "; check #"
                                ~ item.get.id.to!string ~ ", findings in C-" ~ prior["conversation"].get!long.to!string
                                ~ ". No new round created. Post additional context there; after findings or rework, call review_request again.";
                    }
                }
                how = "reviewer of this ticket";
            }
            else if (!(chosen = related(t, by, skipped)).isNull) how = "reviewer of a related ticket";
            else if (!(chosen = sharingTags(t, by, skipped)).isNull) how = "reviewer on the same area";
            else how = "new reviewer";
            const revived = !chosen.isNull && chosen.get.status == StaffStatus.retired;
            if (chosen.isNull) chosen = hire(t, me);
            else if (revived) company.workers.revive(chosen.get, "another review round", TicketId.init, null, false);
            const reviewer = chosen.get;

            // The review check is made on the first round and reopened on a later one.
            ItemId check;
            if (item.isNull)
                check = ItemId(db.insert("INSERT INTO items (owner_type,owner_id,kind,text,reviewer_id,created_by,created_at,updated_at) VALUES ('ticket',?,'check',?,?,?,?,?)", t.id,
                    "Reviewed by @" ~ reviewer.handle ~ ": one-line verdict", reviewer.id, by, now(), now()));
            else
            {
                check = item.get.id;
                db.run("UPDATE items SET state='open', outcome=NULL, updated_by=?, updated_at=?, landing_approval_id=NULL WHERE id=?", by, now(), check);
            }
            const round = db.get("SELECT COUNT(*) n FROM events WHERE type='review.requested' AND entity_type='ticket' AND entity_id=?", t.id)["n"].get!long + 1;
            if (t.status != TicketStatus.review) company.tickets.update(t.id, by, TicketPatch(status: Nullable!TicketStatus(TicketStatus.review)));
            const guided = !company.kb.startupGuidance().isNull;
            const references = company.codeRefs.text(t.id);
            const live = !company.sessions.active(reviewer.id).isNull;
            string[] passedOver;
            foreach (line; skipped)
                if (!passedOver.canFind(line)) passedOver ~= line;
            auto payload = Json(["reviewer": Json(reviewer.id.value), "round": Json(round), "reason": Json(how), "revived": Json(revived), "skipped": Json(passedOver.map!(l => Json(l)).array)]);

            if (!source.isNull)
            {
                // The criteria are fixed now, so that a later edit never changes what this round is judged against.
                const criteria = company.tickets.roundCriteriaFor(t);
                const list = checklist(criteria);
                const section = list.length ? "## Additional review criteria\n\nCheck each criterion below and answer by id in review_submit's `criteria` as `{id, met, note}`. "
                    ~ "A PASS needs all of them met. An unmet criterion counts as a P2 finding, so give a note saying what must change.\n\n" ~ list : "";
                const ask = (guided ? entry(Entry.review, ["task.round": round.to!string, "task.ticket": name, "task.requester": me.handle, "task.sourceid": source.get.id,
                        "task.packet": source.get.json, "task.criteria": section])
                    : "Review round " ~ round.to!string ~ " of " ~ name ~ ", requested by @" ~ me.handle ~ ". Source " ~ source.get.id ~ ".\n\n" ~ source.get.json ~ "\n\n"
                        ~ "Read ticket_get and review_get(ticket=" ~ name ~ ", round=" ~ round.to!string
                        ~ "). Confirm the PR head matches the pinned head (or the exact commit), read the diff and CI, and don't re-run tests; then use review_submit with this round and source_id. "
                        ~ "Return one overall verdict, every actionable finding grouped P1/P2/P3 with location and requested change, and the full supporting report. "
                        ~ "Use direct clarification only for missing facts that block review. Do not post routine progress/verdict chat or use item_set. Do not edit files, change status or assignee. This generic verdict does not grant Git publication approval."
                        ~ (section.length ? "\n\n" ~ section : "")) ~ (references.length ? "\n\n" ~ references : "");
                payload["check"] = check.value;
                payload["requester"] = by.value;
                payload["source_id"] = source.get.id;
                const event = company.events.emit(Emit(type: "review.requested", entity: company.refer(t.id), actor: by, explicitOnly: true, urgent: true,
                    notify: live ? [reviewer.id] : null, summary: ask, payload: payload));
                db.run("INSERT INTO review_rounds (request_event_id,ticket_id,round,requester_id,reviewer_id,item_id,source_id,packet_json,created_at,criteria_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
                    event, t.id, round, by, reviewer.id, check, source.get.id, source.get.json, now(), serializeToJsonString(criteria));
                // A new round on a pull request puts it back to draft; the host leaves one that already is.
                if (heads.length) queueActions(t.id, event, "draft", heads.map!(h => h.pr).array, by);
                if (!live) company.sessions.queue(reviewer.id, ask, Queue(ticket: t.id, position: REVIEW_POOL, wake: [WakeCause.review]));
                company.tickets.log(t.id, by, "note", "Review round " ~ round.to!string ~ " → @" ~ reviewer.handle ~ " (" ~ how ~ "); check #" ~ check.to!string ~ "; structured source "
                    ~ source.get.id);
                return "Review round " ~ round.to!string ~ " of " ~ name ~ " → @" ~ reviewer.handle ~ " (" ~ how ~ "). Source " ~ source.get.id
                    ~ "; use review_get for packet/report. One result notice will return to @" ~ me.handle ~ ".";
            }

            // One review conversation per ticket, between whoever asks and the reviewer; later rounds reuse it.
            const again = round > 1 ? " and what changed since your last round" : "";
            const ask = "Review round " ~ round.to!string ~ " of " ~ name ~ ` "` ~ t.title ~ `", requested by @` ~ me.handle ~ "." ~ (note.length ? "\n\n" ~ note : "") ~ "\n\n"
                ~ (references.length ? references ~ "\n\n" : "") ~ "@" ~ reviewer.handle ~ ": read the ticket with ticket_get" ~ again
                ~ ", then check the work yourself. Post findings here, addressed to @" ~ me.handle ~ ". Then set check #" ~ check.to!string
                ~ " with a one-line verdict: done if it passes, or leave it open with an outcome saying what must change. Do not change the ticket's status or assignee, and do not edit files.";
            auto existing = chat(t.id, reviewer);
            ConversationId conv;
            if (!existing.isNull)
            {
                conv = existing.get;
                company.conversations.enter(conv, me.id);
                company.conversations.enter(conv, reviewer.id);
                company.conversations.post(conv, by, ask, true);
            }
            else
            {
                string[] tags = ["review"] ~ company.tags.of(company.refer(t.id));
                conv = company.conversations.start(OpenConversation(by: by, members: [reviewer.handle], title: "Review: " ~ name ~ " " ~ shortLabel(t.title, t.label), about: [name],
                    tags: tags[0 .. tags.length > 5 ? 5 : $], message: ask, urgent: true));
            }
            const where = "C-" ~ conv.to!string;
            if (!live)
            {
                // Nobody to wake: a new session takes the request as its prompt, so the conversation's notice is not delivered a second time.
                db.run(`UPDATE notices SET delivered_at=?, read_at=? WHERE staff_id=? AND delivered_at IS NULL AND event_id IN
                    (SELECT id FROM events WHERE type<>? AND ((entity_type='conversation' AND entity_id=?) OR (entity_type='ticket' AND entity_id=?)))`, now(), now(), reviewer.id,
                    BROADCAST_TYPE, conv, t.id);
                const earlier = revived ? "You reviewed " ~ name ~ " before, in an earlier session that has since ended. Your earlier findings are in " ~ where ~ ": read them first.\n\n" : "";
                const queued = guided ? entry(Entry.reviewLegacy, ["task.earlierreview": earlier, "task.ticket": name, "task.conversation": where, "task.round": round.to!string,
                        "task.title": t.title, "task.requester": me.handle, "task.reviewnote": note.length ? "\n\n" ~ note : "", "task.reviewer": reviewer.handle, "task.revisioncue": again,
                        "task.check": check.to!string])
                    : earlier ~ "You have been asked to review " ~ name ~ " (" ~ where ~ ").\n\n" ~ ask;
                company.sessions.queue(reviewer.id, queued, Queue(ticket: t.id, position: REVIEW_POOL, conversations: [conv], wake: [WakeCause.review]));
            }
            const whom = "@" ~ reviewer.handle ~ " (" ~ (revived ? "revived " : "") ~ how ~ ")";
            payload["conversation"] = conv.value;
            company.events.emit(Emit(type: "review.requested", entity: company.refer(t.id), actor: by, project_id: t.project_id, payload: payload,
                summary: name ~ " review round " ~ round.to!string ~ " → " ~ whom ~ ", " ~ where));
            company.tickets.log(t.id, by, "note", "Review round " ~ round.to!string ~ " → " ~ whom ~ "; check #" ~ check.to!string ~ "; findings in " ~ where);
            return "Review round " ~ round.to!string ~ " of " ~ name ~ " → " ~ whom ~ ". " ~ name ~ " is in review with check #" ~ check.to!string
                ~ " open for their verdict; findings come in " ~ where ~ ". Answer them there; end your turn while you wait.";
        });
    }

    /**
     * Why someone cannot review a ticket; null when they can. New work goes to someone independent of the
     * ticket who has room. A later round of the same ticket keeps its reviewer, even a retired one, but never
     * against a pause, a conflict or a reviewer pool that is gone.
     */
    package string ineligible(const Staff s, const Ticket t, StaffId by, bool sameTicket = false)
    {
        if (Nullable!StaffId(s.id) == t.assignee_id || Nullable!StaffId(s.id) == t.owner_id || s.id == by) return "reviewer is the assignee, owner or requester";
        if (s.kind != StaffKind.agent) return "reviewer is not a reviewer agent";
        if (!s.admin_retired_at.isNull) return "reviewer was administratively retired";
        if (s.status != StaffStatus.active && !(sameTicket && s.status == StaffStatus.retired)) return "reviewer is " ~ cast(string) s.status;
        bool seated;
        if (s.status == StaffStatus.retired)
        {
            const before = company.tickets.lastWorkerPosition(s.id);
            seated = !before.isNull && before.get.slug == REVIEW_POOL && before.get.deleted_at.isNull;
        }
        else seated = company.org.seatsOf(s.id).any!(p => p.slug == REVIEW_POOL && p.kind == PositionKind.worker);
        if (!seated) return "reviewer pool seat is unavailable";
        const open = db.get(`SELECT COUNT(DISTINCT i.owner_id) n FROM items i JOIN tickets x ON x.id=i.owner_id
            WHERE i.owner_type='ticket' AND i.reviewer_id=? AND i.state='open' AND x.status NOT IN ('done','cancelled')`, s.id)["n"].get!long;
        if (!sameTicket && open >= REVIEW_CAPACITY) return "reviewer already holds " ~ open.to!string ~ " open reviews (capacity " ~ REVIEW_CAPACITY.to!string ~ ")";
        return null;
    }

    // The latest review conversation of a ticket that the reviewer has posted in or been named in.
    private Nullable!ConversationId chat(TicketId ticket, const Staff reviewer)
    {
        auto row = db.get(`SELECT c.id FROM conversations c JOIN links l ON l.from_type='conversation' AND l.from_id=c.id AND l.to_type='ticket' AND l.to_id=?
            WHERE c.kind='chat' AND c.title LIKE ? AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id=c.id AND (m.author_id=? OR m.body LIKE ?))
            ORDER BY c.id DESC LIMIT 1`, ticket, "Review: T-" ~ ticket.to!string ~ " %", reviewer.id, "%@" ~ reviewer.handle ~ "%");
        return row.found ? Nullable!ConversationId(ConversationId(row["id"].get!long)) : Nullable!ConversationId.init;
    }

    private struct Reviewer
    {
        StaffId id;
        string last; /// when they last touched a review check among the tickets asked about
    }

    // Active reviewers with review checks on any of these tickets, most recently busy first.
    private Reviewer[] reviewersOf(const TicketId[] tickets)
    {
        if (!tickets.length) return null;
        return db.all(`SELECT i.reviewer_id id, MAX(i.updated_at) last FROM items i JOIN staff s ON s.id=i.reviewer_id
            WHERE i.owner_type='ticket' AND i.state<>'struck' AND i.owner_id IN (` ~ tickets.map!(t => t.to!string).join(",") ~ `) AND s.status='active'
            GROUP BY i.reviewer_id ORDER BY last DESC, i.reviewer_id`).map!(r => Reviewer(StaffId(r["id"].get!long), r["last"].get!string)).array;
    }

    /// The tickets a ticket is related to by lineage: its parent, siblings and children, what it depends on or was found in, each way.
    TicketId[] relatedTickets(const Ticket t)
    {
        TicketId[] ids;
        foreach (row; db.all(`SELECT ? id UNION SELECT id FROM tickets WHERE parent_id=? OR (? IS NOT NULL AND parent_id=?) OR origin_ticket_id=? UNION SELECT ?
            UNION SELECT depends_on FROM ticket_deps WHERE ticket_id=? UNION SELECT ticket_id FROM ticket_deps WHERE depends_on=?
            UNION SELECT sub_ticket_id FROM items WHERE owner_type='ticket' AND owner_id=? AND sub_ticket_id IS NOT NULL
            UNION SELECT owner_id FROM items WHERE owner_type='ticket' AND sub_ticket_id=?`, t.parent_id, t.id, t.parent_id, t.parent_id, t.id, t.origin_ticket_id, t.id, t.id, t.id, t.id))
        {
            if (row["id"].type != Json.Type.int_) continue;
            const id = TicketId(row["id"].get!long);
            if (id != t.id && !ids.canFind(id)) ids ~= id;
        }
        return ids;
    }

    private Nullable!Staff related(const Ticket t, StaffId by, ref string[] skipped)
    {
        foreach (r; reviewersOf(relatedTickets(t)))
        {
            const s = company.org.staff(r.id);
            const reason = ineligible(s, t, by);
            if (!reason.length) return Nullable!Staff(cast(Staff) s);
            skipped ~= "@" ~ s.handle ~ ": " ~ reason;
        }
        return Nullable!Staff.init;
    }

    // A live reviewer whose reviewed tickets share the most tags with this one, at least one, and who has room.
    private Nullable!Staff sharingTags(const Ticket t, StaffId by, ref string[] skipped)
    {
        const tags = company.tags.of(company.refer(t.id));
        if (!tags.length) return Nullable!Staff.init;
        auto reviewed = db.all("SELECT DISTINCT owner_id id FROM items WHERE owner_type='ticket' AND reviewer_id IS NOT NULL AND owner_id<>?", t.id).map!(r => TicketId(r["id"].get!long)).array;
        Nullable!Staff best;
        size_t bestScore;
        string bestLast;
        foreach (r; reviewersOf(reviewed))
        {
            const s = company.org.staff(r.id);
            const reason = ineligible(s, t, by);
            if (reason.length)
            {
                skipped ~= "@" ~ s.handle ~ ": " ~ reason;
                continue;
            }
            auto theirs = db.all(`SELECT DISTINCT g.name FROM items i JOIN taggings x ON x.entity_type='ticket' AND x.entity_id=i.owner_id JOIN tags g ON g.id=x.tag_id
                WHERE i.owner_type='ticket' AND i.state<>'struck' AND i.reviewer_id=?`, r.id).map!(x => x["name"].get!string).array;
            const score = tags.count!(g => theirs.canFind(g));
            if (score && (best.isNull || score > bestScore || (score == bestScore && r.last > bestLast)))
            {
                best = cast(Staff) s;
                bestScore = score;
                bestLast = r.last;
            }
        }
        return best;
    }

    // A fresh reviewer from the pool, reporting to the ticket's owner. Not a spawn: whoever asks is usually the author, and the ticket's assignee must not change.
    private Staff hire(const Ticket t, const Staff asker)
    {
        import headcount.company.org : Hire;

        auto pool = db.one!Position("SELECT * FROM positions WHERE slug=? AND deleted_at IS NULL", REVIEW_POOL);
        if (pool.isNull || pool.get.kind != PositionKind.worker)
            fail(`There is no "` ~ REVIEW_POOL ~ `" worker pool to take a review from. Ask a manager to define one (position_define kind "worker").`);
        auto above = company.org.managersOf(asker);
        const manager = !t.owner_id.isNull ? company.org.staff(t.owner_id.get) : above.length ? above[0] : asker;
        const named = company.workers.nameFor(pool.get, t.id);
        return company.org.hire(Hire(handle: named.handle, name: named.name, kind: StaffKind.agent, position: pool.get.slug, manager: manager.handle, by: asker.id));
    }

    /**
     * Queue changes of state for pull requests, which the host makes. A newer one replaces any still waiting
     * on the same pull request, except one that may already have reached the forge: that one is settled first.
     */
    package void queueActions(TicketId ticket, EventId request, string action, const string[] prs, StaffId by)
    {
        import headcount.db : now;

        string[] done;
        foreach (pr; prs)
        {
            if (done.canFind(pr)) continue;
            done ~= pr;
            db.run("UPDATE pr_actions SET state='skipped', detail='Replaced by a later review action.', finished_at=? WHERE pr=? AND state='pending' AND mutating_at IS NULL", now(), pr);
            // The host runs a pull request's actions in order, so one in doubt is settled now and not after its wait.
            db.run("UPDATE pr_actions SET next_at=? WHERE pr=? AND state='pending' AND mutating_at IS NOT NULL AND next_at>?", now(), pr, now());
            db.run("INSERT INTO pr_actions (ticket_id,pr,action,request_event_id,actor_id,next_at,created_at) VALUES (?,?,?,?,?,?,?)", ticket, pr, action, request, by, now(), now());
        }
    }

    // ── the verdict ──

    /**
     * Record a reviewer's verdict on a round. Only the reviewer the round was given to may, and only for the
     * packet they were shown. A pass ticks the review check and offers the ticket for sign-off; a request for
     * changes leaves the check open with the verdict as its outcome. The requester and the assignee are told
     * once. Sending the same verdict again changes nothing; a different one needs a new round. Returns the
     * verdict as they are told it.
     */
    string submit(StaffId by, TicketId ticketId, long round, string sourceId, Verdict input)
    {
        import headcount.company.events : Delivery, Emit;
        import headcount.company.tickets : Signoff, SignoffMode;
        import headcount.db : now;

        return db.tx({
            auto found = db.one!Round("SELECT * FROM review_rounds WHERE ticket_id=? AND round=?", ticketId, round);
            if (found.isNull) fail("No structured round. Use the existing review chat for legacy requests.");
            const r = found.get;
            const t = company.tickets.get(ticketId), reviewer = company.org.staff(by);
            if (by != r.reviewer_id || reviewer.status != StaffStatus.active || ineligible(reviewer, t, r.requester_id, true).length)
                fail("Only the active assigned independent reviewer can submit this verdict.");
            if (sourceId != r.source_id) fail("Source fingerprint does not match the immutable review packet.");
            auto latest = db.get("SELECT id FROM events WHERE type='review.requested' AND entity_type='ticket' AND entity_id=? ORDER BY id DESC LIMIT 1", ticketId);
            const item = db.one!Item("SELECT * FROM items WHERE id=?", r.item_id).get;
            if (!r.superseded_at.isNull || !latest.found || latest["id"].get!long != r.request_event_id.value || item.reviewer_id != Nullable!StaffId(by) || item.state == ItemState.struck)
                fail("This review round is superseded or rerouted. Read the latest packet.");
            Verdict result = input;
            auto issues = result.check();
            issues ~= result.contradictions();
            if (issues.length) fail(issues.join("; "));
            const json = result.stored();
            const criteria = r.criteria();
            if (!r.result_json.isNull)
            {
                // The stored verdict is read back through the same checks, so that one recorded before rounds had criteria still equals itself.
                Verdict before = r.verdict.get;
                before.check();
                if (json != before.stored()) fail("A verdict is already recorded; corrections require rework and a new review_request round.");
                return result.text(ticketId, round, criteria);
            }
            if (t.status != TicketStatus.review || item.state != ItemState.open) fail("Ticket/check is no longer pending review. Request a new round after rework.");
            const problem = criteriaProblem(criteria, result.criteria);
            if (problem.length) fail(problem);
            const passed = result.verdict == VerdictKind.pass;
            if (passed && company.tickets.itemsOf(company.refer(ticketId)).any!(i => i.state == ItemState.open && i.id != item.id))
                fail("Other checklist items reopened during review. Complete them before submitting a PASS.");
            const tally = criteria.length ? " [criteria " ~ result.criteria.count!(c => c.met).to!string ~ "/" ~ criteria.length.to!string ~ " met]" : "";
            const outcome = ((passed ? "PASS" : "CHANGES") ~ tally ~ ": " ~ result.summary).jsSlice(LINE);
            db.run("UPDATE items SET state=?, outcome=?, updated_by=?, updated_at=?, landing_approval_id=NULL WHERE id=?", passed ? "done" : "open", outcome, by, now(), item.id);
            const text = result.text(ticketId, round, criteria);
            const link = reportLink(ticketId, round);
            StaffId[] told = [r.requester_id];
            if (!t.assignee_id.isNull) told ~= t.assignee_id.get;
            auto payload = Json(["request_event_id": Json(r.request_event_id.value), "round": Json(round), "source_id": Json(sourceId), "reviewer": Json(by.value), "check": Json(item.id.value),
                "verdict": Json(cast(string) result.verdict), "summary": Json(result.summary), "findings": parseJsonString(result.storedFindings),
                "criteria": parseJsonString(result.storedCriteria), "report": Json(link)]);
            // On a pass the owner hears of the sign-off, so is not told of the verdict as well.
            const event = company.events.emit(Emit(type: "review.completed", entity: company.refer(ticketId), actor: by, notify: told,
                nextUp: [t.assignee_id.get(r.requester_id)],
                excludeNoticeFor: passed ? t.owner_id : Nullable!StaffId.init, explicitOnly: true, delivery: Delivery.batched, summary: text, payload: payload));
            db.run("UPDATE review_rounds SET result_json=?, result_event_id=?, submitted_at=? WHERE request_event_id=?", json, event, now(), r.request_event_id);
            company.tickets.log(ticketId, by, "note", "Review round " ~ round.to!string ~ ": " ~ outcome ~ "; report " ~ link);
            if (passed)
            {
                // The host, not the reviewer, marks the reviewed pull requests ready. A failure there shows on the ticket; the verdict stands.
                const heads = headsOf(r).current_heads;
                offerSignoff(ticketId, by, Signoff(SignoffMode.review, null, headsJson(heads), Nullable!EventId(event)));
                if (heads.length) queueActions(ticketId, r.request_event_id, "ready", heads.map!(h => h.pr).array, by);
            }
            return text;
        });
    }

    private static Json headsJson(const PinnedHead[] heads)
    {
        return heads.length ? Json(heads.map!(h => Json(["pr": Json(h.pr), "head": Json(h.head)])).array) : Json.undefined;
    }

    /**
     * Record that a pull request whose review passed was rebased without changing what was reviewed, so the
     * pass stands on its new head. Only the assignee may say so. The reviewer is told quietly. A rebase that
     * resolved conflicts or changed behaviour needs a new round instead.
     */
    Awaited!Rebased rebase(StaffId by, TicketId ticketId, string note, Nullable!SessionId session = Nullable!SessionId.init)
    {
        import std.regex : ctRegex, matchFirst;
        import std.string : strip;
        import headcount.company.events : Emit;

        const text = note.strip;
        if (!text.length || !text.matchFirst(ctRegex!`[\r\n]`).empty || text.jsLength > 240)
            fail(`Give one line (max 240 chars) saying why the rebase is trivial, e.g. "no conflicts in changed files".`);
        const t = company.tickets.get(ticketId);
        const name = "T-" ~ t.id.to!string;
        if (closed(t.status)) fail(name ~ " is " ~ cast(string) t.status ~ ".");
        if (Nullable!StaffId(by) != t.assignee_id || company.org.staff(by).status != StaffStatus.active) fail("Only the active assignee of " ~ name ~ " can record a rebase of its reviewed PR.");

        static struct Standing
        {
            Round r;
            PinnedHead[] current;
        }

        Standing standing()
        {
            auto latest = db.get("SELECT id FROM events WHERE type='review.requested' AND entity_type='ticket' AND entity_id=? ORDER BY id DESC LIMIT 1", t.id);
            Nullable!Round found;
            if (latest.found) found = db.one!Round("SELECT * FROM review_rounds WHERE request_event_id=?", latest["id"].get!long);
            if (found.isNull || !found.get.superseded_at.isNull) fail(name ~ " has no current structured review round.");
            const r = found.get;
            const round = "Round " ~ r.round.to!string ~ " of " ~ name;
            if (r.result_json.isNull || r.verdict.get.verdict != VerdictKind.pass) fail(round ~ " has no PASS to keep. Request a review round instead.");
            auto check = db.one!Item("SELECT * FROM items WHERE id=?", r.item_id);
            if (check.isNull || check.get.state != ItemState.done) fail("The review check of " ~ name ~ " is no longer passed. Request a review round instead.");
            auto heads = headsOf(r).current_heads;
            if (!heads.length) fail(round ~ " was not requested by PR link, so there is no PR head to move. Request a review round for the new commit.");
            return Standing(cast(Round) r, heads);
        }

        // The forge is read outside the transaction, and the round is looked at again inside it.
        const before = standing();
        return pinned!Rebased(before.current.map!(h => h.pr).array, HeadsFor.rebase, by, ticketId, session, (PinnedHead[] fresh) {
            const live = company.tickets.get(ticketId);
            const now_ = standing();
            if (closed(live.status) || Nullable!StaffId(by) != live.assignee_id || company.org.staff(by).status != StaffStatus.active
                || now_.r.request_event_id != before.r.request_event_id || now_.current != before.current)
                fail("The review round or ticket changed while the PR was being read. Retry.");
            Rebase.Move[] moved;
            foreach (f; fresh)
            {
                const was = now_.current.filter!(c => c.pr == f.pr).front.head;
                if (was != f.head) moved ~= Rebase.Move(f.pr, was, f.head);
            }
            if (!moved.length) fail("No PR head has moved since the reviewed (or last recorded) head; nothing to record.");
            const reviewer = company.org.staff(now_.r.reviewer_id);
            static string brief(string head) => head.length > 12 ? head[0 .. 12] : head;
            const lines = moved.map!(m => m.pr ~ " " ~ brief(m.from) ~ " → " ~ brief(m.to)).join("; ");
            const round = now_.r.round;
            const event = company.events.emit(Emit(type: "review.rebased", entity: company.refer(t.id), actor: by, explicitOnly: true,
                notify: reviewer.status == StaffStatus.active ? [reviewer.id] : null,
                summary: name ~ ": the author recorded a trivial rebase; your round " ~ round.to!string ~ " PASS stands. " ~ lines ~ ". Note: " ~ text ~ ". No action needed.",
                payload: Json(["request_event_id": Json(now_.r.request_event_id.value), "round": Json(round),
                    "moved": Json(moved.map!(m => Json(["pr": Json(m.pr), "from": Json(m.from), "to": Json(m.to)])).array), "note": Json(text)])));
            company.tickets.log(t.id, by, "note", "Trivial rebase, round " ~ round.to!string ~ " PASS kept: " ~ lines ~ " (" ~ text ~ ")");
            renewHeld(t.id);
            // The pass now covers the new head, so a pull request the host could not mark ready while its head had moved can be marked now.
            queueActions(t.id, now_.r.request_event_id, "ready", moved.map!(m => m.pr).array, by);
            return Rebased(event, round, moved, text,
                "The PASS covers the new head. Merge still needs green CI on it. A rebase that resolved conflicts or changed behaviour needs a new review_request round instead.");
        });
    }

    // ── signing off ──

    /**
     * Sign a ticket off on its assignee's word, with no review: they say in a line why none is needed. The
     * heads of its pull requests, those given and those the ticket records, are read and kept with it.
     */
    Awaited!string signOffByAuthor(StaffId by, TicketId ticketId, string reason, const string[] prs = null, Nullable!SessionId session = Nullable!SessionId.init, bool assessment = false)
    {
        import std.algorithm : sort, uniq;
        import headcount.company.tickets : Signoff, SignoffMode;

        const why = terse(reason, LINE, "Reason independent review is unnecessary");
        string[] links()
        {
            const t = company.tickets.get(ticketId);
            if (Nullable!StaffId(by) != t.assignee_id || company.org.staff(by).status != StaffStatus.active) fail("Only the active assignee can sign off without independent review.");
            if (t.status != TicketStatus.inProgress) fail("Author sign-off requires an in-progress ticket. Move back to in_progress before signing off changed work.");
            auto last = db.one!Round("SELECT * FROM review_rounds WHERE ticket_id=? ORDER BY round DESC LIMIT 1", ticketId);
            if (!last.isNull && (last.get.superseded_at.isNull || (!last.get.result_json.isNull && last.get.verdict.get.verdict == VerdictKind.changesRequested)))
                fail("An active review or unresolved review findings require a review verdict.");
            // Before any pull request is read or anything is kept: a ticket with open items is never signed off.
            auto open = company.tickets.itemsOf(company.refer(ticketId)).filter!(i => i.state == ItemState.open).array;
            if (open.length)
            {
                static string numbers(Item[] items) => items.map!(i => "#" ~ i.id.to!string).join(", ");
                auto reviews = open.filter!(i => !i.reviewer_id.isNull).array, others = open.filter!(i => i.reviewer_id.isNull).array;
                string[] said = ["Sign-off refused: T-" ~ ticketId.to!string ~ " has open items " ~ numbers(open) ~ ". Nothing was recorded."];
                if (others.length) said ~= "Mark " ~ numbers(others) ~ " done with its outcome, or strike it with the reason.";
                if (reviews.length)
                    said ~= numbers(reviews) ~ " is a review check reopened when an earlier round was superseded. "
                        ~ "Call review_request for a fresh round, or, if author sign-off is explicitly approved, ask the ticket owner or a manager to strike it with a reason.";
                fail(said.join(" "));
            }
            if (assessment)
            {
                // A pull request the ticket declares as its code is work to hand off, whatever the ticket was called.
                auto declared = company.codeRefs.of(ticketId).filter!(r => r.pr_url.get("").length).map!(r => r.pr_url.get).array ~ prs;
                if (declared.length)
                    fail("An assessment hands off no pull request, and this one names " ~ declared.join(", ") ~ " as its own. Sign off without assessment, or remove the code reference if the work is not this ticket's.");
                return null;
            }
            string[] all = prs.dup ~ recordedPulls(t);
            return all.sort.uniq.array;
        }

        const read = links();
        return pinned!string(read, HeadsFor.signOff, by, ticketId, session, (PinnedHead[] heads) {
            if (links() != read) fail("The ticket PR links changed while being read. Retry sign-off.");
            return offerSignoff(ticketId, by, Signoff(SignoffMode.author, why, headsJson(heads), Nullable!EventId.init, assessment));
        });
    }

    // Whether two links name the same pull request: a forge takes a name in any case.
    private static bool samePull(string a, string b)
    {
        import std.string : stripRight;
        import std.uni : icmp;

        return icmp(a.stripRight("/"), b.stripRight("/")) == 0;
    }

    // The pull requests a ticket records that are not among those given, each once.
    private string[] notAmong(const Ticket t, const string[] pulls)
    {
        string[] others;
        foreach (link; recordedPulls(t))
            if (!pulls.any!(p => samePull(p, link)) && !others.any!(o => samePull(o, link))) others ~= link;
        return others;
    }

    private bool isGated(const Ticket t)
    {
        return !t.project_id.isNull && db.get("SELECT 1 FROM forge_ci_projects WHERE project_id=? AND enforced=1", t.project_id.get).found;
    }

    // The pull request links a ticket records: on its code references and in its result.
    private string[] recordedPulls(const Ticket t)
    {
        string[] links = company.codeRefs.of(t.id).filter!(r => r.pr_url.get("").length).map!(r => r.pr_url.get).array;
        foreach (forge; company.forges) links ~= forge.pullsIn(t.result.get(""));
        return links;
    }

    /// Whether a sign-off leaves a pull request to be merged: one it covers, or one the ticket records. An assessment only cites them.
    bool leavesPull(const Ticket t, const Signoff signoff)
    {
        return !signoff.assessment && ((signoff.heads.type == Json.Type.array && signoff.heads.length) || recordedPulls(t).length);
    }

    /**
     * Sign a ticket off, or hold the sign-off for the checks its project requires. A ticket with no pull
     * request, or in a project that requires none, is signed off at once. Otherwise the sign-off waits, as an
     * event, until the host sees the required checks pass on the exact heads. Returns what happened, in words.
     */
    string offerSignoff(TicketId ticketId, StaffId by, Signoff signoff)
    {
        return offer(ticketId, by, signoff);
    }

    // The snapshot binds an author. For a reviewer it records the context of the approved heads.
    private string signoffBinding(const Ticket t)
    {
        return "[" ~ (t.assignee_id.isNull ? "null" : t.assignee_id.get.to!string) ~ "," ~ (t.project_id.isNull ? "null" : t.project_id.get.to!string) ~ ","
            ~ (t.result.isNull ? "null" : quoted(t.result.get)) ~ ",[" ~ company.codeRefs.of(t.id).map!(r => "[" ~ r.id.to!string ~ "," ~ r.version_.to!string ~ "]").join(",") ~ "]]";
    }

    // Compare only what the original pending event actually retained. Never copy a result,
    // checklist text or the contents of a code reference into the comparison.
    package string reviewAudit(const Ticket t, const HeldSignoff held)
    {
        enum unknown = "Comparison with the pending sign-off is unavailable.";
        Json before;
        try before = parseJsonString(held.binding);
        catch (Exception) return unknown;
        if (before.type != Json.Type.array || before.length != 4 || before[3].type != Json.Type.array
            || (before[2].type != Json.Type.string && before[2].type != Json.Type.null_)) return unknown;
        foreach (i; 0 .. 2)
            if (before[i].type != Json.Type.int_ && before[i].type != Json.Type.null_) return unknown;
        long[long] versions;
        foreach (row; before[3])
        {
            if (row.type != Json.Type.array || row.length != 2 || row[0].type != Json.Type.int_ || row[1].type != Json.Type.int_) return unknown;
            const id = row[0].get!long;
            if (id <= 0 || id in versions || row[1].get!long <= 0) return unknown;
            versions[id] = row[1].get!long;
        }
        auto current = parseJsonString(signoffBinding(t));
        string[] changes;
        if (before[0] != current[0]) changes ~= "assignee changed";
        if (before[1] != current[1]) changes ~= "project changed";
        if (before[2] != current[2]) changes ~= before[2].type == Json.Type.null_ ? "result added" : current[2].type == Json.Type.null_ ? "result removed" : "result changed";
        foreach (row; current[3])
        {
            const id = row[0].get!long;
            const label = "ref " ~ id.to!string;
            auto previous = id in versions;
            if (!previous) changes ~= label ~ " added";
            else if (*previous != row[1].get!long) changes ~= label ~ " revised";
            versions.remove(id);
        }
        foreach (row; before[3])
            if (row[0].get!long in versions) changes ~= "ref " ~ row[0].get!long.to!string ~ " removed";
        return "Compared with pending event " ~ held.event.to!string ~ ", "
            ~ (changes.length ? changes.join(", ") : "no differences in the saved fields")
            ~ ". Checklist comparison unavailable. The PASS covers the reviewed heads only. Later text is outside that review.";
    }

    private string disposition(const Round r, bool superseded)
    {
        if (superseded) return "This review was superseded. Its PASS no longer waits for sign-off.";
        if (r.result_event_id.isNull) return "No recorded PASS event. Sign-off comparison unavailable.";
        const t = company.tickets.get(r.ticket_id);
        auto signed = db.get(`SELECT json_extract(payload,'$.ci.reviewAudit') audit FROM events
            WHERE entity_type='ticket' AND entity_id=? AND type='ticket.signed_off'
            AND json_extract(payload,'$.signoff.review_event_id')=? ORDER BY id DESC LIMIT 1`, r.ticket_id, r.result_event_id.get);
        if (signed.found) return "This PASS completed sign-off." ~ (signed["audit"].type == Json.Type.string ? " " ~ signed["audit"].get!string : "");
        auto pending = latestHeld(r.ticket_id);
        if (pending.isNull || pending.get.signoff.mode != SignoffMode.review || pending.get.signoff.review_event_id != r.result_event_id)
            return "No pending sign-off for this PASS. Check the latest round and ticket history.";
        const held = pending.get;
        if (!waitsOn(r.ticket_id, held)) return "The ticket moved on after this PASS. Check its status and CI history.";
        string why;
        auto eligible = standing(r.ticket_id, held, true, true, &why);
        if (!eligible.isNull)
        {
            if (eligible.get.signoff.heads != held.signoff.heads) why = "Waiting for the host to check the recorded rebase.";
            else if (company.forgeWatch.waitingOn(r.ticket_id).isNull) why = "Cannot read the reviewed heads. Ask a manager to check repository links and forge access.";
            else why = "Waiting for required CI on the reviewed heads. Sign-off is automatic when the checks pass.";
        }
        return why ~ " " ~ reviewAudit(t, held);
    }

    /// A sign-off held for the checks a project requires.
    static struct HeldSignoff
    {
        EventId event; /// the event that holds it
        StaffId by;
        Signoff signoff;
        string binding;

        /// The pull requests it is about.
        string[] pulls() const
        {
            string[] all;
            if (signoff.heads.type == Json.Type.array)
                foreach (i; 0 .. signoff.heads.length) all ~= signoff.heads[i]["pr"].get!string;
            return all;
        }
    }

    private Item[] openItems(TicketId ticket) => company.tickets.itemsOf(company.refer(ticket)).filter!(i => i.state == ItemState.open).array;

    // The latest sign-off held for a ticket, whether or not it still stands.
    private Nullable!HeldSignoff latestHeld(TicketId ticket)
    {
        auto row = db.get("SELECT id,payload FROM events WHERE entity_type='ticket' AND entity_id=? AND type='ticket.ci_pending' ORDER BY id DESC LIMIT 1", ticket);
        if (!row.found) return Nullable!HeldSignoff.init;
        const candidate = parseJsonString(row["payload"].get!string)["candidate"];
        const stored = candidate["signoff"];
        Signoff signoff = {mode: cast(SignoffMode) stored["mode"].get!string, reason: stored["reason"].type == Json.Type.string ? stored["reason"].get!string : null,
            heads: stored["heads"].type == Json.Type.array ? stored["heads"] : Json.undefined};
        if (stored["review_event_id"].type == Json.Type.int_) signoff.review_event_id = EventId(stored["review_event_id"].get!long);
        return Nullable!HeldSignoff(HeldSignoff(EventId(row["id"].get!long), StaffId(candidate["by"].get!long), signoff, candidate["binding"].get!string));
    }

    /**
     * A held sign-off as the ticket would be signed off on it now: null unless its evidence holds. An author's word is
     * about the ticket as it was then. A review's pass is about the pull requests at the heads it names, so it outlasts
     * a change of anything else, but the ticket may record no other pull request. With `carry`, a review's pass that was since carried over trivial rebases stands
     * at the heads it was carried to, and the sign-off comes back at those.
     */
    private Nullable!HeldSignoff standing(TicketId ticketId, const HeldSignoff held, bool gated, bool carry = false, string* why = null)
    {
        enum None = Nullable!HeldSignoff.init;
        Nullable!HeldSignoff blocked(string reason)
        {
            if (why !is null) *why = reason;
            return None;
        }
        auto same = Nullable!HeldSignoff(cast() held);
        const t = company.tickets.get(ticketId);
        if (gated && !isGated(t)) return blocked("No active project CI gate. Ask a manager to check the project settings.");
        if (held.signoff.mode != SignoffMode.review && signoffBinding(t) != held.binding) return None;
        auto open = openItems(ticketId);
        if (open.length) return blocked("Resolve open items " ~ open.map!(i => "#" ~ i.id.to!string).join(", ") ~ " before sign-off.");
        if (notAmong(t, held.pulls).length)
            return blocked("Unreviewed pull requests in the code references or result. Check the links against the packet and have any additional work reviewed.");
        auto round = db.one!Round("SELECT * FROM review_rounds WHERE ticket_id=? ORDER BY round DESC LIMIT 1", ticketId);
        bool asked(string verdict) => !round.get.result_json.isNull && parseJsonString(round.get.result_json.get)["verdict"] == Json(verdict);
        const actor = company.org.staff(held.by);
        if (held.signoff.mode == SignoffMode.author)
            return actor.status == StaffStatus.active && t.assignee_id == Nullable!StaffId(held.by)
                && (round.isNull || (!round.get.superseded_at.isNull && !asked("changes_requested"))) ? same : None;
        if (held.signoff.mode != SignoffMode.review || round.isNull || !round.get.superseded_at.isNull || round.get.result_event_id != held.signoff.review_event_id || !asked("pass"))
            return blocked("No matching current PASS. Check the latest review.");
        const r = round.get;
        auto latest = db.get("SELECT id FROM events WHERE type='review.requested' AND entity_type='ticket' AND entity_id=? ORDER BY id DESC LIMIT 1", ticketId);
        auto item = db.get("SELECT state, reviewer_id FROM items WHERE id=?", r.item_id);
        // The pass was given by a reviewer then active. Finishing with it gives them no new work, so they may have been paused or retired since.
        if (!latest.found || latest["id"].get!long != r.request_event_id.value) return blocked("A different review is current. Check the latest round.");
        if (!item.found || item["state"] != Json("done") || item["reviewer_id"] != Json(r.reviewer_id.value))
            return blocked("Review check #" ~ r.item_id.to!string ~ " is missing, incomplete or reassigned. Check its history.");
        if (actor.id != r.reviewer_id || Nullable!StaffId(actor.id) == t.owner_id || Nullable!StaffId(actor.id) == t.assignee_id || !actor.deleted_at.isNull)
            return blocked("The reviewer no longer qualifies as independent. Ask the owner to check the assignments.");
        auto heads = headsOf(r);
        if (headsJson(heads.current_heads) == held.signoff.heads) return same;
        if (carry && heads.heads.length && held.signoff.heads.type == Json.Type.array && held.signoff.heads.length && carriedFrom(r, held, heads))
        {
            same.get.signoff.heads = headsJson(heads.current_heads);
            return same;
        }
        return blocked("The pending heads do not match this PASS or a verified rebase. Check the review history.");
    }

    // Whether a round's recorded rebases lead from its pinned heads through those a sign-off was held at, all of them after its verdict and at least one after the hold.
    private static bool carriedFrom(const Round round, const HeldSignoff held, const Heads heads)
    {
        import std.regex : ctRegex, matchFirst;

        PinnedHead[] current = heads.heads.dup;
        foreach (i, h; current)
            if (current[0 .. i].any!(o => o.pr == h.pr)) return false;
        if (round.result_event_id.isNull || held.event <= round.result_event_id.get) return false;
        bool reached;
        foreach (rebase; heads.rebases)
        {
            if (rebase.event > held.event && !reached)
            {
                if (headsJson(current) != held.signoff.heads) return false;
                reached = true;
            }
            if (rebase.event <= round.result_event_id.get || !rebase.moved.length) return false;
            foreach (i, m; rebase.moved)
                if (rebase.moved[0 .. i].any!(o => o.pr == m.pr)) return false;
            foreach (m; rebase.moved)
            {
                auto at = current.countUntil!(h => h.pr == m.pr);
                if (at < 0 || current[at].head != m.from || m.from == m.to || m.to.matchFirst(ctRegex!`^[a-fA-F0-9]{40}$`).empty) return false;
                current[at].head = m.to;
            }
        }
        return reached;
    }

    // Whether a ticket still waits on a held sign-off: it is where the sign-off left it and its status has not moved since.
    private bool waitsOn(TicketId ticket, const HeldSignoff held)
    {
        const status = company.tickets.get(ticket).status;
        return (status == TicketStatus.inProgress || (status == TicketStatus.review && held.signoff.mode == SignoffMode.review))
            && !db.get(`SELECT 1 FROM events WHERE entity_type='ticket' AND entity_id=? AND id>? AND type IN ('ticket.status','ticket.signed_off','ticket.landed')
                AND json_extract(payload, '$.to') IS NOT NULL LIMIT 1`, ticket, held.event).found;
    }

    /**
     * Say what keeps a ticket from being signed off on a pass it holds, to its owner and assignee and on the ticket,
     * once for each thing that does. Returns what was found, said now or before; null when nothing is in the way
     * that they could clear.
     */
    private string sayWhatStops(TicketId ticket, const HeldSignoff held)
    {
        if (held.signoff.mode != SignoffMode.review) return null;
        auto round = db.one!Round("SELECT * FROM review_rounds WHERE ticket_id=? ORDER BY round DESC LIMIT 1", ticket);
        if (round.isNull || !round.get.superseded_at.isNull || round.get.result_event_id != held.signoff.review_event_id) return null;
        const t = company.tickets.get(ticket);
        const others = notAmong(t, held.pulls);
        auto open = openItems(ticket);
        string[] ways, short_;
        if (others.length)
        {
            ways ~= "The ticket also records " ~ others.join(", ") ~ ", which the review did not cover. If that is not this ticket's work, remove it from the code references (code_ref_remove) or the result. "
                ~ "If it is, request a review round that names it.";
            short_ ~= "remove from its code references or result, or have reviewed, " ~ others.join(", ");
        }
        if (open.length)
        {
            const items = open.map!(i => "#" ~ i.id.to!string).join(", ");
            ways ~= "The ticket has open items: " ~ items ~ ". Mark each done or strike it.";
            short_ ~= "close its open items " ~ items;
        }
        if (!ways.length) return null;
        const said = "T-" ~ ticket.to!string ~ " passed review but cannot be signed off yet. " ~ ways.join(" ") ~ " The pass is kept: once nothing is in the way and CI passes, the ticket is signed off by itself.";
        // A line of the log is cut short, so there the remedy comes first.
        sayBlocked(ticket, held, said, "Passed review. Before it is signed off: " ~ short_.join("; ") ~ ".");
        return said;
    }

    /// Say what the forge shows to keep a waiting sign-off from ever being made, the same way.
    void sayStalled(TicketId ticket, const string[] ways)
    {
        auto held = heldSignoff(ticket);
        if (!held.isNull) sayBlocked(ticket, held.get, "T-" ~ ticket.to!string ~ " waits for CI but cannot be signed off as it is. " ~ ways.join(" "), ways.join(" "));
    }

    private void sayBlocked(TicketId ticket, const HeldSignoff held, string said, string line)
    {
        import headcount.company.events : Delivery, Emit;

        const t = company.tickets.get(ticket);
        const from = held.signoff.review_event_id.isNull ? held.event : held.signoff.review_event_id.get;
        auto last = db.get("SELECT payload FROM events WHERE entity_type='ticket' AND entity_id=? AND id>? AND type='ticket.signoff_blocked' ORDER BY id DESC LIMIT 1", ticket, from);
        if (last.found && parseJsonString(last["payload"].get!string)["said"] == Json(said)) return;
        company.events.emit(Emit(type: "ticket.signoff_blocked", entity: company.refer(ticket), explicitOnly: true, notify: [t.owner_id.get(StaffId.init), t.assignee_id.get(StaffId.init)],
            delivery: Delivery.batched, summary: said, payload: Json(["said": Json(said)])));
        company.tickets.log(ticket, held.by, "note", line);
    }

    /**
     * Bring a waiting sign-off up to the heads its review's pass was carried to, so that the checks are read on
     * those. Returns whether the ticket holds a sign-off that stands, renewed or not.
     */
    bool renewHeld(TicketId ticket)
    {
        import headcount.company.events : Emit;

        return db.tx({
            auto held = latestHeld(ticket);
            if (held.isNull || !waitsOn(ticket, held.get)) return false;
            auto now_ = standing(ticket, held.get, true, true);
            if (now_.isNull)
            {
                if (isGated(company.tickets.get(ticket))) sayWhatStops(ticket, held.get);
                return false;
            }
            if (now_.get.signoff.heads != held.get.signoff.heads)
            {
                auto candidate = parseJsonString(db.get("SELECT payload FROM events WHERE id=?", held.get.event)["payload"].get!string)["candidate"];
                candidate["signoff"]["heads"] = now_.get.signoff.heads;
                company.events.emit(Emit(type: "ticket.ci_pending", entity: company.refer(ticket), actor: held.get.by, explicitOnly: true, summary: "Waiting for required CI.",
                    payload: Json(["candidate": candidate])));
            }
            return true;
        });
    }

    /**
     * The sign-off a ticket is holding for its checks, when it still stands and the ticket has not moved on.
     * With `gated` false, whether it would stand without the gate, which is what turning a gate off asks.
     */
    Nullable!HeldSignoff heldSignoff(TicketId ticket, bool gated = true)
    {
        auto held = latestHeld(ticket);
        return !held.isNull && waitsOn(ticket, held.get) && !standing(ticket, held.get, gated).isNull ? held : Nullable!HeldSignoff.init;
    }

    /// A project's gate was turned off: every sign-off it was holding that stands on its own evidence goes through now. Returns the tickets signed off.
    TicketId[] releaseHeld(ProjectId project)
    {
        import headcount.company.tickets : TicketPatch;

        TicketId[] released;
        foreach (row; db.all("SELECT id FROM tickets WHERE project_id=? AND status IN ('in_progress','review') ORDER BY id", project))
        {
            const ticket = TicketId(row["id"].get!long);
            auto held = heldSignoff(ticket, false);
            if (held.isNull) continue;
            company.tickets.update(ticket, held.get.by, TicketPatch(status: Nullable!TicketStatus(TicketStatus.signedOff)), Nullable!Signoff(held.get.signoff));
            released ~= ticket;
        }
        return released;
    }

    private string offer(TicketId ticketId, StaffId by, Signoff signoff)
    {
        import headcount.company.events : Emit;
        import headcount.company.tickets : TicketPatch;

        const t = company.tickets.get(ticketId);
        const gated = isGated(t);
        if (!gated || !leavesPull(t, signoff)) return company.tickets.update(ticketId, by, TicketPatch(status: Nullable!TicketStatus(TicketStatus.signedOff)), Nullable!Signoff(signoff));

        const binding = signoffBinding(t);
        void wait(Json retryAfter = Json.undefined)
        {
            auto candidate = Json(["by": Json(by.value), "signoff": signoff.toJson, "binding": Json(binding)]);
            if (retryAfter.type != Json.Type.undefined) candidate["retryAfter"] = retryAfter;
            company.events.emit(Emit(type: "ticket.ci_pending", entity: company.refer(ticketId), actor: by, explicitOnly: true, summary: "Waiting for required CI.",
                payload: Json(["candidate": candidate])));
        }

        auto previous = db.get("SELECT id,payload FROM events WHERE entity_type='ticket' AND entity_id=? AND type='ticket.ci_pending' ORDER BY id DESC LIMIT 1", ticketId);
        if (previous.found)
        {
            const id = previous["id"].get!long;
            const was = parseJsonString(previous["payload"].get!string)["candidate"];
            if (was["binding"] == Json(binding) && was["by"] == Json(by.value) && was["signoff"]["heads"] == signoff.heads)
            {
                // What the ticket's status did after that sign-off was offered, if anything.
                auto later = db.get(`SELECT type, json_extract(payload, '$.ci.candidateId') failed FROM events WHERE entity_type='ticket' AND entity_id=? AND id>?
                    AND type IN ('ticket.status','ticket.signed_off','ticket.landed') AND json_extract(payload, '$.to') IS NOT NULL ORDER BY id DESC LIMIT 1`, ticketId, id);
                auto failure = db.get(`SELECT json_extract(payload, '$.ci.checks') checks FROM events WHERE entity_type='ticket' AND entity_id=? AND type='ticket.status'
                    AND json_extract(payload, '$.ci.candidateId')=? AND json_extract(payload, '$.ci.state')='fail'`, ticketId, id);
                if (failure.found)
                {
                    const stillFailed = later.found && later["type"] == "ticket.status" && later["failed"].type == Json.Type.int_ && later["failed"].get!long == id;
                    if (stillFailed)
                    {
                        Json[] failed;
                        foreach (check; parseJsonString(failure["checks"].get!string))
                            if (check["state"] == "failure") failed ~= check;
                        wait(Json(failed));
                        return "Resubmitted. Waiting for a newer CI attempt.";
                    }
                }
                if (!later.found) return "Sign-off is already waiting for required CI.";
            }
        }
        wait();
        if (const stops = sayWhatStops(ticketId, latestHeld(ticketId).get)) return stops;
        return "Sign-off recorded. Waiting for required CI on the exact pull request heads.";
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

unittest
{
    import core.time : hours;
    import std.algorithm : startsWith;
    import std.datetime.systime : Clock;
    import std.datetime.timezone : UTC;
    import std.exception : collectExceptionMsg;

    import headcount.agent : AccountKind, Model, UsageReading, UsageWindow, WEEK_MS;
    import headcount.company : testCompany, testPosition;
    import headcount.company.accounts : AccountSpec;
    import headcount.company.org : Hire;
    import headcount.company.projects : DefineProject;
    import headcount.company.tickets : CreateTicket, TicketPatch;
    import headcount.db : timestamp;
    import headcount.forge : PullHead, PullState, TestForge;

    // A packet's stored form and fingerprint are those the Node server gives the same packet.
    enum SHA = "0123456789abcdef0123456789abcdef01234567";
    Packet linked = {prs: ["https://github.com/a/b/pull/1"], brief: Nullable!string("x \"q\"\nline")};
    const pinned = identity(linked, [PinnedHead("https://github.com/a/b/pull/1", SHA)]);
    assert(pinned.json == `{"prs":["https://github.com/a/b/pull/1"],"heads":[{"pr":"https://github.com/a/b/pull/1","head":"` ~ SHA ~ `"}],"brief":"x \"q\"\nline"}`);
    assert(pinned.id == "ecafc4f2d134cadd315089f66964ded70a765144208491b1ba4bc762bf1ccdf7");
    Packet exact = {commit: Nullable!string(SHA), branch: Nullable!string(" main ")};
    assert(!exact.check().length && identity(exact).id == "7af672cd3b577d8020217782822c3af18113b11592958fdd8163d40866e6d7bf");
    Packet empty, lopsided = {artifact: Nullable!string("V-3"), prs: ["ftp://x/y", "nonsense"]};
    assert(empty.check() == ["(root): Provide PR link(s), or for work with no PR an exact commit or artifact ID plus SHA-256"]);
    assert(lopsided.check() == ["prs.0: Use HTTP(S) PR references", "prs.1: Invalid URL", "prs.1: Use HTTP(S) PR references", "(root): Artifact ID and SHA-256 must be supplied together",
        "(root): For PR review, send only packet.prs. The harness pins each head. Omit commit, branch, artifact and artifact_sha256."]);
    Packet mixed = {prs: ["https://github.com/a/b/pull/1"], branch: Nullable!string("topic")};
    assert(mixed.check() == ["(root): For PR review, send only packet.prs. The harness pins each head. Omit commit, branch, artifact and artifact_sha256."]);
    Packet blank = {branch: Nullable!string("  "), artifact: Nullable!string("V-1")};
    assert(blank.check() == ["branch: Too small: expected string to have >=1 characters",
        "(root): Provide PR link(s), or for work with no PR an exact commit or artifact ID plus SHA-256", "(root): Artifact ID and SHA-256 must be supplied together"]);

    auto company = testCompany();
    scope (exit) company.close();
    company.accounts.hostAccount = "";
    AccountSpec spec = {name: "main", provider: "claude", kind: AccountKind.profile, value: "C:/profiles/main"};
    const at = Clock.currTime(UTC());
    UsageReading seen;
    seen.ok = true;
    seen.checked_at = at.timestamp;
    seen.models = [Model("claude-opus-5-5")];
    seen.windows = [UsageWindow(Nullable!string("claude:seven_day"), Nullable!long(WEEK_MS), "Weekly", Nullable!double(20), Nullable!string((at + 1.hours).timestamp))];
    company.accounts.setUsage(company.accounts.define(spec).id, seen);
    auto forge = new TestForge;
    forge.pulls = ["https://forge.test/store/pull/4": PullHead(SHA, PullState.open), "https://forge.test/store/pull/5": PullHead(SHA, PullState.closed)];
    company.forges = [forge];

    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Write the store", assignee: "ada"));
    Packet byLink = {prs: ["https://forge.test/store/pull/4"]};
    Nullable!Packet with_(Packet p) => Nullable!Packet(p);

    // Refusals that come before anything is written.
    Packet elsewhere = {prs: ["https://example.com/x"]}, shut = {prs: ["https://forge.test/store/pull/5"]};
    assert(collectExceptionMsg(company.reviews.request(ada, ticket, null, with_(elsewhere)))
        == "Not a Test pull request URL: https://example.com/x. Use https://forge.test/<repo>/pull/<n>, or give an exact commit.");
    assert(collectExceptionMsg(company.reviews.request(ada, ticket, null, with_(shut))) == "https://forge.test/store/pull/5 is closed; review requires an open PR.", collectExceptionMsg(company.reviews.request(ada, ticket, null, with_(shut))));
    assert(collectExceptionMsg(company.reviews.request(ada, ticket, null, with_(empty))).startsWith("Bad review packet: (root): Provide PR link(s)"));
    assert(collectExceptionMsg(company.reviews.request(ada, ticket, null, with_(byLink))).startsWith(`There is no "reviewer" worker pool to take a review from.`));
    testPosition(company, "reviewer", "Reviewer", PositionId.init, "worker");

    // A first round by pull request link: a fresh reviewer, the head pinned, the pull request sent back to draft, and the reviewer's session queued with the request.
    const source = identity(Packet(prs: ["https://forge.test/store/pull/4"], brief: Nullable!string("Mind the locks")), [PinnedHead("https://forge.test/store/pull/4", SHA)]);
    assert(company.reviews.request(ada, ticket, " Mind the locks ", with_(byLink)).now == "Review round 1 of T-1 → @reviewer-t1 (new reviewer). Source " ~ source.id
        ~ "; use review_get for packet/report. One result notice will return to @ada.");
    const reviewer = company.org.staff("reviewer-t1");
    auto round = company.reviews.get(ticket);
    assert(round.reviewer == "@reviewer-t1" && round.requester == "@ada" && round.round == 1 && round.heads.get == [PinnedHead("https://forge.test/store/pull/4", SHA)]);
    assert(company.db.get("SELECT packet_json FROM review_rounds WHERE ticket_id=?", ticket)["packet_json"] == source.json);
    assert(company.tickets.get(ticket).status == TicketStatus.review && company.tickets.get(ticket).assignee_id.get == ada && reviewer.manager_id.get == manu);
    assert(company.db.get("SELECT action, state FROM pr_actions WHERE pr='https://forge.test/store/pull/4'")["action"] == "draft");
    auto session = company.sessions.active(reviewer.id).get;
    assert(session.prompt.get.startsWith("Review round 1 of T-1, requested by @ada. Source " ~ source.id ~ ".\n\n" ~ source.json) && session.prompt_wake == `["start","review"]`
        && session.ticket_id.get == ticket);

    // Asking again for the same source changes nothing; another source is refused while the round is pending.
    assert(company.reviews.request(ada, ticket, "Mind the locks", with_(byLink)).now == "Review round 1 of T-1 is already pending with @reviewer-t1; source " ~ source.id
        ~ ". Use review_get; no new round created.");
    assert(collectExceptionMsg(company.reviews.request(ada, ticket, "Something else", with_(byLink)))
        == "This pending round has an immutable packet. Enter rework before requesting a different source; use review_get for its packet.");
    assert(collectExceptionMsg(company.reviews.request(ada, ticket)) == "This check uses structured reviews. Supply its source packet; review_get shows the previous packet.");
    assert(company.db.get("SELECT COUNT(*) n FROM review_rounds")["n"] == 1);

    // A review without a packet runs in a conversation of its own, with a check for the verdict. Only the ticket's people may ask.
    const other = company.tickets.create(CreateTicket(by: manu, title: "Read the store", assignee: "ada"));
    assert(collectExceptionMsg(company.reviews.request(reviewer.id, other)) == "Only the assignee or owner of T-2 (or a manager) can ask for its review.");
    const answer = company.reviews.request(ada, other, "First cut").now;
    const second = company.org.staff("reviewer-t2");
    const check = company.db.get("SELECT id FROM items WHERE owner_type='ticket' AND owner_id=? AND reviewer_id=?", other, second.id)["id"].get!long;
    assert(answer == "Review round 1 of T-2 → @reviewer-t2 (new reviewer). T-2 is in review with check #" ~ check.to!string
        ~ " open for their verdict; findings come in C-1. Answer them there; end your turn while you wait.", answer);
    const asked = company.sessions.active(second.id).get;
    assert(asked.prompt.get.startsWith("You have been asked to review T-2 (C-1).\n\nReview round 1 of T-2 \"Read the store\", requested by @ada.\n\nFirst cut\n\n@reviewer-t2: read the ticket with ticket_get, then check")
        && asked.prompt_convs == "[1]");
    assert(company.reviews.request(ada, other).now.startsWith("Review round 1 of T-2 is already pending with @reviewer-t2; check #" ~ check.to!string ~ ", findings in C-1."));

    // The verdict: only the round's reviewer, only for the packet shown, and a request for changes must name some.
    Verdict changes = {verdict: VerdictKind.changesRequested, summary: " Locks leak ", findings: [Finding(FindingPriority.p1, "store.d:10", "Release the lock\non error")],
        report: "Long report."};
    Verdict vague = {verdict: VerdictKind.changesRequested, summary: "Hm", report: "x"};
    Verdict broken = {verdict: VerdictKind.pass, summary: "", findings: [Finding(FindingPriority.p1, "a\nb", "")], report: " "};
    assert(collectExceptionMsg(company.reviews.submit(ada, ticket, 1, source.id, changes)) == "Only the active assigned independent reviewer can submit this verdict.");
    assert(collectExceptionMsg(company.reviews.submit(reviewer.id, ticket, 1, "0", changes)) == "Source fingerprint does not match the immutable review packet.");
    assert(collectExceptionMsg(company.reviews.submit(reviewer.id, ticket, 1, source.id, vague)) == "Changes requested needs actionable findings or an unmet criterion");
    assert(collectExceptionMsg(company.reviews.submit(reviewer.id, ticket, 1, source.id, broken)) == "summary: Too small: expected string to have >=1 characters; "
        ~ "findings.0.location: Use one line; findings.0.change: Too small: expected string to have >=1 characters; report: Too small: expected string to have >=1 characters; "
        ~ "PASS cannot contain blocking P1/P2 findings");
    assert(collectExceptionMsg(company.reviews.submit(reviewer.id, ticket, 7, source.id, changes)) == "No structured round. Use the existing review chat for legacy requests.");
    const told = company.reviews.submit(reviewer.id, ticket, 1, source.id, changes);
    assert(told == "T-1 review round 1: CHANGES REQUESTED — Locks leak\n\nP1\n\n1. [ ] store.d:10 — Release the lock\n   on error\n\n"
        ~ "[Full report](/api/tickets/1/reviews/1/report) (review_get ticket=T-1 round=1)", told);
    assert(company.db.get("SELECT result_json FROM review_rounds WHERE ticket_id=? AND round=1", ticket)["result_json"]
        == `{"verdict":"changes_requested","summary":"Locks leak","findings":[{"priority":"P1","location":"store.d:10","change":"Release the lock\non error"}],"report":"Long report.","criteria":[]}`);
    auto reviewCheck = company.db.one!Item("SELECT * FROM items WHERE owner_type='ticket' AND owner_id=? AND reviewer_id IS NOT NULL", ticket).get;
    assert(reviewCheck.state == ItemState.open && reviewCheck.outcome.get == "CHANGES: Locks leak" && company.tickets.get(ticket).status == TicketStatus.review);
    assert(company.reviews.submit(reviewer.id, ticket, 1, source.id, changes) == told);
    Verdict pass = {verdict: VerdictKind.pass, summary: "Good", report: "All checked."};
    assert(collectExceptionMsg(company.reviews.submit(reviewer.id, ticket, 1, source.id, pass)) == "A verdict is already recorded; corrections require rework and a new review_request round.");
    assert(collectExceptionMsg(company.reviews.rebase(ada, ticket, "clean")) == "Round 1 of T-1 has no PASS to keep. Request a review round instead.");

    // After rework the same reviewer takes the next round; a pass ticks the check, signs the ticket off and asks the host to mark the pull request ready.
    company.tickets.update(ticket, ada, TicketPatch(status: Nullable!TicketStatus(TicketStatus.inProgress)));
    assert(company.reviews.request(ada, ticket, "Mind the locks", with_(byLink)).now.startsWith("Review round 2 of T-1 → @reviewer-t1 (reviewer of this ticket). Source " ~ source.id));
    assert(collectExceptionMsg(company.reviews.submit(reviewer.id, ticket, 1, source.id, pass)) == "This review round is superseded or rerouted. Read the latest packet.");
    assert(company.reviews.submit(reviewer.id, ticket, 2, source.id, pass).startsWith("T-1 review round 2: PASS — Good"));
    assert(company.reviews.get(ticket).signoff_status.get.canFind("completed sign-off"));
    reviewCheck = company.db.one!Item("SELECT * FROM items WHERE id=?", reviewCheck.id).get;
    assert(reviewCheck.state == ItemState.done && reviewCheck.outcome.get == "PASS: Good" && company.tickets.get(ticket).status == TicketStatus.signedOff);
    assert(company.db.get("SELECT action FROM pr_actions WHERE state='pending' ORDER BY id DESC LIMIT 1")["action"] == "ready");
    const signed = company.reviews.signOff(ticket).get;
    assert(signed.mode == "review" && signed.by == "@reviewer-t1" && signed.heads.get == [PinnedHead("https://forge.test/store/pull/4", SHA)]);

    // A rebase that changed nothing reviewed keeps the pass on the new head; one with nothing moved is not recorded.
    enum MOVED = "89abcdef0123456789abcdef0123456789abcdef";
    assert(collectExceptionMsg(company.reviews.rebase(ada, ticket, "clean rebase")) == "No PR head has moved since the reviewed (or last recorded) head; nothing to record.");
    assert(collectExceptionMsg(company.reviews.rebase(reviewer.id, ticket, "clean rebase")) == "Only the active assignee of T-1 can record a rebase of its reviewed PR.");
    forge.pulls["https://forge.test/store/pull/4"] = PullHead(MOVED, PullState.open);
    const rebased = company.reviews.rebase(ada, ticket, " clean rebase ").now;
    assert(rebased.round == 2 && rebased.note == "clean rebase" && rebased.moved == [Rebase.Move("https://forge.test/store/pull/4", SHA, MOVED)]);
    assert(company.reviews.get(ticket).current_heads.get == [PinnedHead("https://forge.test/store/pull/4", MOVED)] && company.reviews.signOff(ticket).get.heads.get[0].head == MOVED);

    // The assignee signs off work that needs no review, with the heads of its pull requests read and kept.
    const docs = company.tickets.create(CreateTicket(by: manu, title: "Describe the store", assignee: "ada"));
    assert(collectExceptionMsg(company.reviews.signOffByAuthor(ada, docs, "Docs only")).startsWith("Author sign-off requires an in-progress ticket."));
    company.tickets.update(docs, ada, TicketPatch(status: Nullable!TicketStatus(TicketStatus.inProgress)));
    assert(collectExceptionMsg(company.reviews.signOffByAuthor(manu, docs, "Docs only")) == "Only the active assignee can sign off without independent review.");
    // Not while an item is open, and then nothing is read or kept.
    import std.format : format;
    import headcount.db : now;

    const ordinary = company.db.insert("INSERT INTO items (owner_type,owner_id,kind,text,state,created_by,created_at,updated_at) VALUES ('ticket',?,'check','spelling','open',?,?,?)", docs, manu, now(), now());
    const reopened = company.db.insert("INSERT INTO items (owner_type,owner_id,kind,text,state,reviewer_id,created_by,created_at,updated_at) VALUES ('ticket',?,'check','review','open',?,?,?,?)",
        docs, reviewer.id, manu, now(), now());
    const eventsBefore = company.db.get("SELECT max(id) n FROM events")["n"];
    assert(collectExceptionMsg(company.reviews.signOffByAuthor(ada, docs, "Docs only", ["https://forge.test/store/pull/4"])) == format(
        "Sign-off refused: T-%s has open items #%s, #%s. Nothing was recorded. Mark #%s done with its outcome, or strike it with the reason. #%s is a review check reopened when an earlier round was superseded. "
        ~ "Call review_request for a fresh round, or, if author sign-off is explicitly approved, ask the ticket owner or a manager to strike it with a reason.",
        docs, ordinary, reopened, ordinary, reopened));
    assert(company.db.get("SELECT max(id) n FROM events")["n"] == eventsBefore && company.tickets.get(docs).status == TicketStatus.inProgress);
    company.db.run("UPDATE items SET state='done' WHERE id IN (?,?)", ordinary, reopened);
    company.reviews.signOffByAuthor(ada, docs, "Docs only", ["https://forge.test/store/pull/4"]).now;
    const vouched = company.reviews.signOff(docs).get;
    assert(company.tickets.get(docs).status == TicketStatus.signedOff && vouched.mode == "author" && vouched.reason.get == "Docs only" && vouched.heads.get[0].head == MOVED);

    // In a project that requires checks, a sign-off with a pull request waits for them, and asking again does not queue it twice.
    company.projects.define(DefineProject(by: manu, slug: "store", name: Nullable!string("Store")));
    const gatedProject = company.projects.get("store").id;
    company.db.run("INSERT INTO forge_ci_projects (project_id, enforced) VALUES (?,1)", gatedProject);
    const gated = company.tickets.create(CreateTicket(by: manu, title: "Vacuum the store", assignee: "ada", project: "store"));
    company.tickets.update(gated, ada, TicketPatch(status: Nullable!TicketStatus(TicketStatus.inProgress)));
    assert(company.reviews.signOffByAuthor(ada, gated, "One line", ["https://forge.test/store/pull/4"]).now == "Sign-off recorded. Waiting for required CI on the exact pull request heads.");
    assert(company.reviews.signOffByAuthor(ada, gated, "One line", ["https://forge.test/store/pull/4"]).now == "Sign-off is already waiting for required CI.");
    assert(company.tickets.get(gated).status == TicketStatus.inProgress && company.db.get("SELECT COUNT(*) n FROM events WHERE type='ticket.ci_pending'")["n"] == 1);

    // The held sign-off stands while nothing it was made of moves, and goes through when the project's gate is turned off.
    assert(company.reviews.heldSignoff(gated).get.by == ada && company.reviews.heldSignoff(gated).get.signoff.reason == "One line");
    company.db.run("DELETE FROM forge_ci_projects WHERE project_id=?", gatedProject);
    assert(company.reviews.heldSignoff(gated).isNull && !company.reviews.heldSignoff(gated, false).isNull);
    assert(company.reviews.releaseHeld(gatedProject) == [gated] && company.tickets.get(gated).status == TicketStatus.signedOff);
    assert(company.reviews.signOff(gated).get.reason.get == "One line" && company.reviews.releaseHeld(gatedProject) is null);

    // A related ticket goes to a reviewer already on its lineage.
    const child = company.tickets.create(CreateTicket(by: manu, title: "Index the store", assignee: "ada", parent: ticket));
    assert(company.reviews.request(ada, child).now.startsWith("Review round 1 of T-5 → @reviewer-t1 (reviewer of a related ticket)."));

    // A pass held for checks is carried with a trivial rebase: the checks are then awaited on the new head, also once the reviewer has retired.
    enum NEXT = "fedcba9876543210fedcba9876543210fedcba98";
    company.db.run("INSERT INTO forge_ci_projects (project_id, enforced) VALUES (?,1)", gatedProject);
    const carried = company.tickets.create(CreateTicket(by: manu, title: "Lock the store", assignee: "ada", project: "store"));
    company.tickets.update(carried, ada, TicketPatch(status: Nullable!TicketStatus(TicketStatus.inProgress)));
    company.reviews.request(ada, carried, null, with_(byLink)).now;
    const judge = company.org.staff(company.reviews.get(carried).reviewer[1 .. $]);
    company.reviews.submit(judge.id, carried, 1, company.reviews.get(carried).source_id, pass);
    assert(company.tickets.get(carried).status == TicketStatus.review && company.reviews.heldSignoff(carried).get.signoff.heads[0]["head"] == MOVED);
    assert(company.reviews.renewHeld(carried) && company.db.get("SELECT COUNT(*) n FROM events WHERE type='ticket.ci_pending' AND entity_id=?", carried)["n"] == 1);
    forge.pulls["https://forge.test/store/pull/4"] = PullHead(NEXT, PullState.open);
    company.reviews.rebase(ada, carried, "clean rebase").now;
    auto renewed = company.reviews.heldSignoff(carried).get;
    assert(renewed.signoff.heads[0]["head"] == NEXT && renewed.by == judge.id && renewed.signoff.mode == SignoffMode.review);
    assert(company.db.get("SELECT COUNT(*) n FROM events WHERE type='ticket.ci_pending' AND entity_id=?", carried)["n"] == 2);
    company.db.run("UPDATE staff SET status='retired' WHERE id=?", judge.id);
    assert(company.reviews.renewHeld(carried) && !company.reviews.heldSignoff(carried).isNull);
    // One stranded at the old head, as an earlier build left it, is brought forward when next looked at.
    company.db.run("DELETE FROM events WHERE id=?", renewed.event);
    assert(company.reviews.heldSignoff(carried).isNull && company.reviews.renewHeld(carried) && company.reviews.heldSignoff(carried).get.signoff.heads[0]["head"] == NEXT);

    // A pass is about the pull requests it names: it outlasts a change of the result, and waits, with the reason said once, while the ticket records another.
    company.db.run("UPDATE staff SET status='active' WHERE id=?", judge.id);
    size_t blocked(TicketId id) => company.db.get("SELECT COUNT(*) n FROM events WHERE type='ticket.signoff_blocked' AND entity_id=?", id)["n"].get!size_t;
    const noted = company.tickets.create(CreateTicket(by: manu, title: "Sweep the store", assignee: "ada", project: "store"));
    company.tickets.update(noted, ada, TicketPatch(status: Nullable!TicketStatus(TicketStatus.inProgress), result: Nullable!string("See https://forge.test/store/pull/9.")));
    assert(collectExceptionMsg(company.reviews.request(ada, noted, null, with_(byLink)).now)
        == "T-" ~ noted.to!string ~ " also records https://forge.test/store/pull/9, which this packet does not name, so a PASS could not sign it off. Name it in packet.prs if this ticket's work is there. "
        ~ "Otherwise remove it from the ticket's code references (code_ref_remove) or its result.");
    void result(string text) { company.tickets.update(noted, ada, TicketPatch(result: Nullable!string(text))); }
    result("Swept in https://forge.test/Store/pull/4/.");
    company.reviews.request(ada, noted, null, with_(byLink)).now;
    company.reviews.submit(company.org.staff(company.reviews.get(noted).reviewer[1 .. $]).id, noted, 1, company.reviews.get(noted).source_id, pass);
    assert(!company.reviews.heldSignoff(noted).isNull && !blocked(noted));
    auto unverifiable = company.reviews.heldSignoff(noted).get;
    unverifiable.binding = "[]";
    assert(company.reviews.reviewAudit(company.tickets.get(noted), unverifiable).canFind("unavailable"));
    result("Swept, and told Manu.");
    company.db.run("UPDATE staff SET status='paused' WHERE id=(SELECT reviewer_id FROM review_rounds WHERE ticket_id=? ORDER BY round DESC LIMIT 1)", noted);
    assert(company.reviews.renewHeld(noted) && !company.reviews.heldSignoff(noted).isNull && !blocked(noted));
    result("Swept, like https://forge.test/store/pull/9.");
    foreach (time; 0 .. 2) assert(!company.reviews.renewHeld(noted) && company.reviews.heldSignoff(noted).isNull && blocked(noted) == 1);
    assert(company.db.get("SELECT body FROM ticket_log WHERE ticket_id=? ORDER BY id DESC LIMIT 1", noted)["body"].get!string == "Passed review. Before it is signed off: remove from its code references or result, or have reviewed, https://forge.test/store/pull/9.");
    assert(company.db.get("SELECT COUNT(*) n FROM notices n JOIN events e ON e.id=n.event_id WHERE e.type='ticket.signoff_blocked' AND e.entity_id=?", noted)["n"] == 2);
    result("Swept.");
    assert(company.reviews.renewHeld(noted) && company.reviews.heldSignoff(noted).get.signoff.heads.length == 1 && blocked(noted) == 1);

    // An assessment keeps the pull requests it cites as citations: none is pinned, waited on for checks or marked ready.
    const looked = company.tickets.create(CreateTicket(by: manu, title: "Weigh up the parked store", assignee: "ada", project: "store"));
    company.tickets.update(looked, ada, TicketPatch(status: Nullable!TicketStatus(TicketStatus.inProgress), result: Nullable!string("Keep https://forge.test/store/pull/4 parked.")));
    const waits = company.db.get("SELECT COUNT(*) n FROM events WHERE type='ticket.ci_pending'")["n"];
    assert(collectExceptionMsg(company.reviews.signOffByAuthor(ada, looked, "Assessed", ["https://forge.test/store/pull/4"], Nullable!SessionId.init, true)).startsWith("An assessment hands off no pull request"));
    company.reviews.signOffByAuthor(ada, looked, "Assessed", null, Nullable!SessionId.init, true).now;
    const assessed = company.reviews.signOff(looked).get;
    assert(company.tickets.get(looked).status == TicketStatus.signedOff && (assessed.heads.isNull || !assessed.heads.get.length) && company.tickets.get(looked).result.get.canFind("pull/4"));
    assert(company.db.get("SELECT COUNT(*) n FROM events WHERE type='ticket.ci_pending'")["n"] == waits && company.forgeWatch.landing(looked).isNull);
    assert(company.db.get("SELECT json_extract(payload, '$.signoff.assessment') a FROM events WHERE type='ticket.signed_off' AND entity_id=?", looked)["a"] == 1);
    // One that declares a pull request as its code has work to hand off, and says so.
    import headcount.company.coderefs : CodeTarget;

    const built = company.tickets.create(CreateTicket(by: manu, title: "Build the store", assignee: "ada", project: "store"));
    company.tickets.update(built, ada, TicketPatch(status: Nullable!TicketStatus(TicketStatus.inProgress)));
    CodeTarget code = {repo_url: Nullable!string("https://forge.test/store"), pr_url: Nullable!string("https://forge.test/store/pull/4")};
    company.codeRefs.add(built, ada, code);
    assert(collectExceptionMsg(company.reviews.signOffByAuthor(ada, built, "Assessed", null, Nullable!SessionId.init, true)).canFind("names https://forge.test/store/pull/4 as its own"));

    // A verdict goes at once to the assignee and a sign-off to whoever merges; the rest hear of them as usual. Nobody hears twice.
    company.db.run("DELETE FROM forge_ci_projects");
    testPosition(company, "boss", "Boss", PositionId.init, "worker", true);
    StaffId agent(string handle, string position) => company.org.hire(Hire(handle: handle, kind: StaffKind.agent, position: position, manager: "manu")).id;
    const owns = agent("owns", "boss"), merges = agent("merges", "boss"), looks = agent("looks", "coder");
    company.db.run("INSERT INTO subscriptions (staff_id,target_type,target,created_at) VALUES (?,'event_type','ticket.signed_off',?)", looks, now());
    TicketId begun(string assignee)
    {
        const id = company.tickets.create(CreateTicket(by: owns, title: "Paint the store", assignee: assignee, project: "store"));
        company.tickets.update(id, company.org.staff(assignee).id, TicketPatch(status: Nullable!TicketStatus(TicketStatus.inProgress)));
        return id;
    }

    // Who was told of the ticket's last event of a type, by name, with a "!" where at once.
    string heard(TicketId id, string type)
    {
        return company.db.all("SELECT s.handle, n.urgent FROM notices n JOIN staff s ON s.id=n.staff_id WHERE n.event_id=(SELECT MAX(id) FROM events WHERE type=? AND entity_type='ticket' AND entity_id=?) ORDER BY s.handle",
            type, id).map!(n => n["handle"].get!string ~ (n["urgent"].get!long ? "!" : "")).join(" ");
    }

    string signedOff(bool pull = true)
    {
        const id = begun("ada");
        company.reviews.signOffByAuthor(ada, id, "Small", pull ? ["https://forge.test/store/pull/4"] : null).now;
        return heard(id, "ticket.signed_off");
    }

    void merging(string who) { company.projects.define(DefineProject(by: manu, slug: "store", merger: Nullable!string(who))); }
    assert(signedOff() == "looks owns", signedOff());
    merging("@merges");
    assert(signedOff() == "looks merges! owns", signedOff());
    company.db.run("INSERT INTO subscriptions (staff_id,target_type,target,created_at) VALUES (?,'event_type','ticket.signed_off',?)", merges, now());
    assert(signedOff() == "looks merges! owns", signedOff());
    // With nothing to merge it is the owner's to close.
    assert(signedOff(false) == "looks merges owns!", signedOff(false));
    // One who may not merge just now is told like anyone who watches.
    company.db.run("UPDATE staff SET status='paused' WHERE id=?", merges);
    assert(signedOff() == "looks merges owns", signedOff());
    merging("@owns");
    assert(signedOff() == "looks merges owns!", signedOff());
    company.db.run("UPDATE staff SET status='active' WHERE id=?", merges);
    merging("@merges");
    void judged(TicketId id, StaffId asks, Verdict verdict)
    {
        company.reviews.request(asks, id, null, with_(byLink)).now;
        const view = company.reviews.get(id);
        company.reviews.submit(company.org.staff(view.reviewer[1 .. $]).id, id, view.round, view.source_id, verdict);
    }

    const passes = begun("ada");
    judged(passes, owns, changes);
    assert(heard(passes, "review.completed") == "ada! owns", heard(passes, "review.completed"));
    company.tickets.update(passes, ada, TicketPatch(status: Nullable!TicketStatus(TicketStatus.inProgress)));
    judged(passes, ada, pass);
    assert(heard(passes, "review.completed") == "ada!" && heard(passes, "ticket.signed_off") == "ada looks merges! owns", heard(passes, "ticket.signed_off"));
    // An owner who does the work hears of a pass through the sign-off alone, so that is at once.
    const own = begun("owns");
    judged(own, owns, pass);
    assert(heard(own, "review.completed") == "" && heard(own, "ticket.signed_off") == "looks merges! owns!", heard(own, "ticket.signed_off"));
}

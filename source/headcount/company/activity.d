/// What a member has been doing, told from the events they caused.
module headcount.company.activity;

import std.algorithm : canFind, map, startsWith;
import std.array : array;
import std.conv : to;
import std.range : take;
import std.regex : ctRegex, matchAll, matchFirst, regex, replaceAll;
import std.string : indexOf, strip;
import std.typecons : Nullable;

import headcount.company : Company;
import headcount.company.presence : restCategory;
import headcount.company.types;
import headcount.db : DB;

/// The kinds of event that count as a member's activity, each with what to say when its own text may not be shown.
immutable string[2][] ACTIVITY_LABELS = [
    ["worker.progress", "Progress"], ["ticket.created", "Filed ticket"], ["ticket.updated", "Updated ticket"],
    ["ticket.revised", "Revised ticket"], ["ticket.progress", "Ticket progress"], ["ticket.misdirection", "Changed ticket"],
    ["ticket.status", "Changed ticket status"], ["ticket.assigned", "Changed ticket assignment"], ["ticket.unblocked", "Unblocked ticket"],
    ["ticket.landed", "Completed ticket"], ["ticket.signed_off", "Signed off ticket"], ["review.requested", "Requested review"],
    ["kb.created", "Wrote article"], ["kb.updated", "Updated article"], ["kb.archived", "Archived article"],
    ["conversation.opened", "Opened conversation"], ["conversation.invited", "Invited participants"],
    ["conversation.concluded", "Concluded conversation"],
    ["session.input", "Sent session input"], ["session.ended", "Ended session"],
    ["staff.paused", "Paused member"], ["staff.resumed", "Resumed member"], ["rest.noted", "Recorded a rest note"],
];

private string labelOf(string type)
{
    foreach (l; ACTIVITY_LABELS)
        if (l[0] == type) return l[1];
    return null;
}

/// One line of shared progress.
struct Progress
{
    string summary, at;
    string[] refs;
}

/// One thing a member did.
struct Deed
{
    EventId id;
    string type, at, summary;
    string[] refs;
}

/// A page of a member's activity, newest first. `older` is the cursor for the next page.
struct ActivityPage
{
    string member;
    Nullable!Ticket current; /// the open ticket their live session is on, when it is theirs
    Deed[] events;
    Nullable!EventId older;
}

private struct Caused
{
    string summary, created_at, type;
    Nullable!string entity_type;
    Nullable!long entity_id;
    StaffId actor_id;
}

private enum CAUSED = "summary, created_at, type, entity_type, entity_id, actor_id";

// Collapse white space and keep the head of a text.
private string brief(string text, size_t most)
{
    return text.replaceAll(ctRegex!`\s+`, " ").strip.take(most).to!string;
}

/**
 * An event's summary without the envelope its emitter wrapped it in: who did it and on which ticket are already
 * shown beside it. Only that known envelope is cut, never a ticket's title met elsewhere in the text.
 */
string concise(string type, Nullable!string entityType, Nullable!long entityId, string summary, string handle)
{
    auto text = summary;
    const onTicket = entityType.get("") == "ticket";
    const ticket = "T-" ~ entityId.get(0).to!string;
    if (type == "worker.progress")
    {
        const prefix = "@" ~ handle ~ (onTicket ? " (" ~ ticket ~ ")" : "") ~ ": ";
        if (text.startsWith(prefix)) text = text[prefix.length .. $];
    }
    else if (onTicket)
    {
        const prefix = ticket ~ ` "`, marker = `" — @` ~ handle;
        if (text.startsWith(prefix))
        {
            const end = text.indexOf(marker, prefix.length);
            if (end >= 0)
            {
                auto m = text[end + marker.length .. $].matchFirst(ctRegex!(`^(?: noted| revised the ticket)?: (.*)$`, "s"));
                if (!m.empty) text = m[1];
            }
        }
        if (type == "ticket.created") text = "Filed ticket";
        if (type == "ticket.landed")
        {
            auto m = text.matchFirst(regex(`^Landed: ` ~ ticket ~ ` ".*?" — (.*)$`, "s"));
            text = m.empty ? "Completed ticket" : "Completed: " ~ m[1];
        }
    }
    return brief(text, 320);
}

final class Activity
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    private Progress line(Caused e)
    {
        const ticket = e.entity_type.get("") == "ticket" && db.get("SELECT id FROM tickets WHERE id=?", e.entity_id.get(0)).type != Json.Type.undefined;
        const readable = ticket || (e.type == "worker.progress" && e.entity_type.get("") == "staff" && e.entity_id.get(0) == e.actor_id.value);
        return Progress(readable ? concise(e.type, e.entity_type, e.entity_id, e.summary, company.org.staff(e.actor_id).handle) : labelOf(e.type), e.created_at,
            ticket ? ["T-" ~ e.entity_id.get.to!string] : null);
    }

    /// The last few things an agent reported: its progress notes and its own ticket changes, newest first.
    Progress[] progress(StaffId staffId)
    {
        return db.list!Caused("SELECT " ~ CAUSED ~ " FROM events WHERE actor_id=?
            AND (type='worker.progress' OR type='ticket.progress' OR type='ticket.status') ORDER BY id DESC LIMIT 8", staffId).map!(e => line(e)).array;
    }

    /// The last progress note written in one session.
    Nullable!Progress progress(const Session x)
    {
        auto e = db.one!Caused("SELECT " ~ CAUSED ~ " FROM events WHERE type='worker.progress' AND actor_id=?
            AND json_extract(payload, '$.session')=? ORDER BY id DESC LIMIT 1", x.staff_id, x.id);
        return e.isNull ? Nullable!Progress.init : Nullable!Progress(line(e.get));
    }

    // Whether a written reference names something that exists.
    private bool readable(string reference)
    {
        if (reference.matchFirst(ctRegex!`^(T-\d+|C-\d+|kb:[a-z0-9-]+)$`).empty) return false;
        try
        {
            company.links.resolve(reference);
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    /// Fifty of a member's deeds before the given event, newest first. Text is shown only where its subject can be read.
    ActivityPage page(string handle, Nullable!string before = Nullable!string.init)
    {
        import std.array : join;
        import std.string : replace;

        const member = company.org.staff(handle);
        long upTo = long.max;
        if (!before.isNull)
        {
            if (before.get.matchFirst(ctRegex!`^[1-9]\d{0,15}$`).empty) fail("Invalid activity cursor");
            upTo = before.get.to!long;
        }

        static struct Row
        {
            EventId id;
            string type;
            Nullable!string entity_type;
            Nullable!long entity_id;
            string summary, created_at;
            Nullable!long rest_id;
            Nullable!string rest_category, rest_reason, rest_on;
            Nullable!TicketId rest_ticket;
            Nullable!string old_category;
        }

        enum PAYLOAD = "CASE WHEN json_valid(e.payload) THEN e.payload ELSE '{}' END";
        enum KINDS = ACTIVITY_LABELS.map!(l => "'" ~ l[0] ~ "'").join(",");
        auto rows = db.list!Row("SELECT e.id, e.type, e.entity_type, e.entity_id, e.summary, e.created_at, r.id rest_id, r.category rest_category,
            r.reason rest_reason, r.on_ref rest_on, r.ticket_id rest_ticket,
            CASE WHEN e.type='rest.noted' THEN json_extract(" ~ PAYLOAD ~ ",'$.category') END old_category
            FROM events e LEFT JOIN rest_notes r ON e.type='rest.noted' AND r.staff_id=e.actor_id AND r.id=json_extract(" ~ PAYLOAD ~ ",'$.note')
            WHERE e.actor_id=? AND e.id<? AND e.type IN (" ~ KINDS ~ ") ORDER BY e.id DESC LIMIT 51", member.id, upTo);

        ActivityPage page = {member: member.handle};
        foreach (e; rows[0 .. $ > 50 ? 50 : $])
        {
            string[] refs;
            void add(string reference)
            {
                if (!refs.canFind(reference)) refs ~= reference;
            }

            const kind = e.entity_type.get("");
            string entity;
            if (kind == "ticket") entity = "T-" ~ e.entity_id.get(0).to!string;
            else if (kind == "conversation") entity = "C-" ~ e.entity_id.get(0).to!string;
            else if (kind == "kb_article") entity = company.links.label(company.refer(Entity.article, e.entity_id.get(0)));
            const known = entity !is null && readable(entity);
            if (known) add(entity);
            // Only progress text and the summaries of readable tickets and articles carry content.
            const textAllowed = (e.type == "worker.progress" && ((kind == "staff" && e.entity_id.get(0) == member.id.value) || (kind == "ticket" && known)))
                || (kind == "ticket" && known && !e.type.matchFirst(ctRegex!`^ticket\.(created|updated|revised|progress|misdirection|landed|signed_off|status|assigned)$`).empty)
                || (kind == "kb_article" && known && !e.type.matchFirst(ctRegex!`^kb\.(created|updated|archived)$`).empty);
            auto summary = textAllowed ? concise(e.type, e.entity_type, e.entity_id, e.summary, member.handle) : labelOf(e.type);
            if (e.type == "rest.noted")
            {
                // Only the note this event recorded, never the member's latest one.
                const noted = !e.rest_id.isNull;
                const raw = noted ? e.rest_category : e.old_category;
                const category = !raw.isNull && raw.get.length <= 40 ? restCategory(raw.get) : null;
                const reason = noted && !e.rest_reason.isNull ? brief(e.rest_reason.get, 160) : "";
                string target;
                if (noted && !e.rest_on.isNull && e.rest_on.get.length <= 128 && !e.rest_on.get.matchFirst(ctRegex!`^(@[a-z0-9][a-z0-9_-]*|[TDC]-\d+|kb:[a-z0-9-]+)$`).empty)
                {
                    const on = e.rest_on.get;
                    try
                    {
                        if (on[0] == '@') company.org.staff(on[1 .. $]);
                        else if (on.startsWith("D-")) company.requests.get(RequestId(on[2 .. $].to!long));
                        else company.links.resolve(on);
                        target = on;
                    }
                    catch (Exception)
                    {
                    }
                }
                if (target !is null) add(target);
                if (!e.rest_ticket.isNull && readable("T-" ~ e.rest_ticket.get.to!string)) add("T-" ~ e.rest_ticket.get.to!string);
                summary = "Stopped" ~ (category.length ? ": " ~ category : "") ~ (target !is null ? " on " ~ target : "")
                    ~ (reason.length ? " — " ~ reason : " — No reason recorded.");
            }
            foreach (m; summary.matchAll(ctRegex!`\b(T-\d+|C-\d+|kb:[a-z0-9-]+)\b`))
                if (readable(m[0])) add(m[0]);
            page.events ~= Deed(e.id, e.type, e.created_at, summary, refs);
        }
        if (rows.length > 50) page.older = rows[49].id;

        auto active = company.sessions.active(member.id);
        if (!active.isNull && !active.get.ticket_id.isNull)
        {
            const t = company.tickets.get(active.get.ticket_id.get);
            if (t.assignee_id.get(StaffId.init) == member.id && t.status != TicketStatus.done && t.status != TicketStatus.cancelled) page.current = t;
        }
        return page;
    }
}

import vibe.data.json : Json;

unittest
{
    import std.exception : collectExceptionMsg;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;
    import headcount.db : now;

    alias S = Nullable!string;
    alias N = Nullable!long;
    assert(concise("worker.progress", S("ticket"), N(4), "@ada (T-4): reading\n the  store", "ada") == "reading the store");
    assert(concise("worker.progress", S("staff"), N(2), "@ada: thinking", "ada") == "thinking");
    assert(concise("ticket.progress", S("ticket"), N(4), `T-4 "A "quoted" title" — @ada noted: half way`, "ada") == "half way");
    assert(concise("ticket.landed", S("ticket"), N(4), `Landed: T-4 "Title" — merged as abc`, "ada") == "Completed: merged as abc");
    assert(concise("ticket.created", S("ticket"), N(4), `T-4 "Title" filed`, "ada") == "Filed ticket");

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Port the store", assignee: "ada"));
    company.tickets.note(ticket, ada, "half way");
    company.db.run("INSERT INTO rest_notes (staff_id,ticket_id,category,reason,on_ref,turns,created_at) VALUES (?,?,'waiting-on-review','Asked  manu','@manu',1,?)", ada, ticket, now());
    company.db.run(`INSERT INTO events (type, entity_type, entity_id, actor_id, summary, payload, created_at) VALUES ('rest.noted','staff',?,?,'rested',json_object('note', last_insert_rowid()),?)`,
        ada, ada, now());

    auto told = company.activity.progress(ada);
    assert(told.length == 1 && told[0].summary == "half way" && told[0].refs == ["T-1"]);
    auto page = company.activity.page("ada");
    assert(page.member == "ada" && page.current.isNull && page.older.isNull && page.events.length == 2);
    assert(page.events[0].summary == "Stopped: waiting on @manu — Asked manu" && page.events[0].refs == ["@manu", "T-1"]);
    assert(page.events[1].type == "ticket.progress" && page.events[1].summary == "half way" && page.events[1].refs == ["T-1"]);
    assert(company.activity.page("ada", S(page.events[1].id.to!string)).events.length == 0);
    assert(collectExceptionMsg(company.activity.page("ada", S("0x1"))) == "Invalid activity cursor");
}

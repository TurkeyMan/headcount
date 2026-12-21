/**
 * Taking a queued session's turn.
 *
 * A turn begins by claiming it: in one transaction the session's waiting prompt becomes the prompt in hand,
 * the session is marked running, and the notices that may ride along are taken with it. If the host dies
 * after that, the next one finds the prompt in hand and queues it again; nothing is lost and nothing is
 * given twice without saying so.
 *
 * A session's first prompt is more than its task: it carries what the organisation already knows of the
 * subject, so that the first move is to read and ask, and the criteria its work will be reviewed against.
 * Its home is prepared here too, since the instructions file and the first prompt are written from the
 * same guidance and must agree.
 */
module headcount.host.claim;

import std.algorithm : canFind, filter, map;
import std.array : array, join;
import std.conv : to;
import std.path : buildPath, dirName;
import std.string : indexOf;
import std.typecons : Nullable;

import vibe.data.json : Json, serializeToJsonString;

import headcount.agent : mergeWake, parseWake, WakeCause;
import headcount.company : Company;
import headcount.company.events : PendingNotice;
import headcount.company.homes : prepare;
import headcount.company.startup : Task;
import headcount.company.types;
import headcount.db : found, now;
import headcount.host.delivery : carriedOf, chatsOf, deliveryText, noticeWake;

/// A turn that has been claimed and is about to be given to its backend.
struct Claim
{
    string home; /// the session's directory, made ready
    string prompt; /// what the backend is to be given
    string dispatch; /// the same without what a session is only told the first time; what is queued again if the turn is lost. Empty for none.
    long firstPromptState; /// 0: no first prompt prepared; 1: prepared and not yet known to have arrived
    bool firstRun; /// the session has never run
    ConversationId[] chats; /// the chats this turn is charged to
    WakeCause[] wake; /// why the turn runs
    string startedAt;
    string[] diagnostics; /// what preparing its guidance had to say
    NoticeId[] notices; /// every notice the prompt carries: received once a backend takes the prompt in
}

// What the organisation already knows about a ticket, and what its work will be reviewed against.
private string startingPoints(Company company, const Staff me, TicketId id)
{
    auto t = company.tickets.get(id);
    const known = company.kb.whoKnows(t.title ~ " " ~ company.tags.of(company.refer(t.id)).join(" "), me.id, 3);
    string[] lines;
    if (known.already_written.length) lines ~= "Articles: " ~ known.already_written.join("; ");
    if (known.past_work.length) lines ~= "Finished work on similar ground: " ~ known.past_work.join("; ");
    if (known.people.length)
        lines ~= "People with context: " ~ known.people.map!(p => p.who ~ " (" ~ p.because[0 .. p.because.length > 2 ? 2 : $].join(", ") ~ ")").join("; ");
    string points;
    if (lines.length) points = "\n\n[Starting points the harness found for this ticket. Read and ask before exploring from scratch.]\n" ~ lines.join("\n");
    // The author meets the criteria while choosing an approach, not first in a review's verdict. A reviewer is given their round's own.
    const criteria = t.assignee_id.get(StaffId.init) == me.id ? company.tickets.renderReviewCriteria(t) : null;
    if (criteria.length)
        points ~= "\n\n[Review criteria for this ticket. Every review round checks each by id, so let them shape your approach; ticket_get shows the current list.]\n"
            ~ criteria[1 .. $].join("\n");
    return points;
}

/**
 * Claim a queued session's turn. To be called inside the transaction that decided it may start. `addressed`
 * says whether a notice is aimed at the agent, for the record of why the turn runs. Throws
 * `StartupGuidanceError` when the session's guidance cannot be rendered; the transaction then leaves the
 * session queued with its input.
 */
Claim claim(Company company, const Session s, const Staff me, scope bool delegate(const PendingNotice) addressed)
{
    auto db = company.db;
    Claim c;
    const given = s.prompt.get("");
    const message = given.length ? given : "Continue.";
    // A session is given its token on its first turn. One moved to another backend has no session there yet, but has run.
    c.firstRun = db.get("SELECT token FROM sessions WHERE id=?", s.id)["token"].type != Json.Type.string;
    const first = c.firstRun && !s.first_prompt_state;
    string points;
    if (first && !s.ticket_id.isNull) points = startingPoints(company, me, s.ticket_id.get);

    Nullable!Position role;
    if (!s.position_id.isNull) role = company.org.position(s.position_id.get);
    else
    {
        auto seats = company.org.seatsOf(me.id);
        if (seats.length) role = seats[0];
    }
    auto documents = company.startup.documents(s, me, role, first ? Nullable!Task(Task(message, points)) : Nullable!Task.init);
    auto context = db.context;
    const name = "S-" ~ s.id.to!string ~ "-" ~ me.handle;
    c.home = s.home_dir.get("");
    if (!c.home.length)
    {
        if (context is null) throw new Exception("Home bootstrap requires an owning company database");
        c.home = documents.isNull ? buildPath(context.homesDir, name) : buildPath(dirName(context.dbPath), "homes", name);
    }
    string rendered;
    if (documents.isNull) prepare(c.home);
    else
    {
        c.diagnostics = documents.get.diagnostics;
        // The instructions file of a new home is a copy people can read of what the session is told.
        prepare(c.home, documents.get.homeText);
        rendered = documents.get.taskPrompt;
    }

    // Notices that may ride along are taken in the same transaction as the prompt. The first prompt already
    // gives the ticket's criteria, so a notice about that ticket is given without its own copy of them.
    auto notices = company.events.takeNotices(s.staff_id, Nullable!SessionId.init, true);
    const own = first && !s.ticket_id.isNull && company.tickets.get(s.ticket_id.get).assignee_id.get(StaffId.init) == me.id;
    if (own)
        foreach (ref n; notices)
            if (n.entity_type == Entity.ticket && n.entity_id == s.ticket_id.get.value)
            {
                const cut = n.body.indexOf("\nReview criteria (");
                if (cut >= 0) n.body = n.body[0 .. cut];
            }
    const told = deliveryText(notices, false, Nullable!SessionId(s.id));
    c.prompt = [rendered.length ? rendered : message ~ points, told].filter!(p => p.length).join("\n\n");
    c.dispatch = [rendered.length ? rendered : given, told].filter!(p => p.length).join("\n\n");
    c.firstPromptState = rendered.length ? 1 : s.first_prompt_state;

    try
        foreach (chat; parseChats(s.prompt_convs)) c.chats ~= chat;
    catch (Exception) {}
    foreach (chat; chatsOf(notices))
        if (!c.chats.canFind(chat)) c.chats ~= chat;
    // Why this turn runs. A queued prompt with no cause on record came some way that left none.
    c.wake = parseWake(mergeWake(parseWake(s.prompt_wake), c.firstRun ? [WakeCause.start] : null,
        notices.length ? noticeWake(notices, Nullable!SessionId(s.id), addressed) : null));
    if (!c.wake.length) c.wake = [WakeCause.other];
    c.startedAt = now();

    auto active = Json.emptyObject;
    active["text"] = c.dispatch.length ? Json(c.dispatch) : Json(null);
    active["convs"] = Json(c.chats.map!(chat => Json(chat.value)).array);
    active["wake"] = Json(c.wake.map!(w => Json(cast(string) w)).array);
    db.run("UPDATE sessions SET status='running', active_prompt=?, prompt=NULL, prompt_convs='[]', prompt_wake='[]', first_prompt_state=?, pause_now=0, interrupt_by=NULL, "
        ~ "home_dir=?, updated_at=? WHERE id=?", active.toString, c.firstPromptState, c.home, c.startedAt, s.id);
    // Those queued with the prompt earlier, and those joining it now.
    company.events.carry(carriedOf(notices, Nullable!SessionId(s.id)), s.id);
    c.notices = company.events.carriedBy(s.id);
    return c;
}

private ConversationId[] parseChats(string json)
{
    import vibe.data.json : parseJsonString;

    ConversationId[] chats;
    if (!json.length) return chats;
    foreach (c; parseJsonString(json)) chats ~= ConversationId(c.to!long);
    return chats;
}

unittest
{
    import std.algorithm : startsWith;
    import std.file : exists, rmdirRecurse, tempDir;

    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.events : Emit;
    import headcount.company.org : Hire;
    import headcount.company.sessions : Queue;
    import headcount.company.tickets : CreateTicket;

    const root = buildPath(tempDir, "headcount-claim-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    auto company = testCompany();
    scope (exit) company.close();
    company.db.context = new CompanyContext(root, "main");
    company.accounts.hostAccount = "";
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Count the rows", assignee: "ada"));
    company.db.run("UPDATE notices SET delivered_at=? WHERE staff_id=?", now(), ada);
    // A worker's first session, as the queue leaves it: a prompt, a ticket, and no token yet.
    const id = SessionId(company.db.insert("INSERT INTO sessions (staff_id,status,prompt,ticket_id,created_at,updated_at) VALUES (?,'queued','Start on the ticket.',?,?,?)",
        ada, ticket, now(), now()));
    // Something that only informs waits for a turn that runs anyway, and rides along with this one.
    company.events.emit(Emit(type: "ticket.noted", entity: company.refer(ticket), actor: manu, summary: "@manu noted T-" ~ ticket.to!string, notify: [ada]));

    const me = company.org.staff(ada);
    auto taken = company.db.tx(() => claim(company, company.sessions.get(id), me, n => false));
    assert(taken.firstRun && taken.home == buildPath(root, "homes", "S-" ~ id.to!string ~ "-ada") && exists(taken.home));
    assert(taken.prompt.startsWith("Start on the ticket.") && taken.wake.canFind(WakeCause.start) && taken.firstPromptState == 0);
    auto row = company.sessions.get(id);
    assert(row.status == SessionStatus.running && row.prompt.isNull && row.home_dir.get == taken.home && row.prompt_convs == "[]");
    import vibe.data.json : parseJsonString;

    const active = parseJsonString(row.active_prompt.get);
    assert(active["text"].get!string == taken.dispatch && active["wake"].length == taken.wake.length);
    // What rode along is delivered with the turn.
    if (taken.prompt.indexOf("[Harness notices: 1 new]") >= 0)
        assert(!company.db.get("SELECT 1 FROM notices WHERE staff_id=? AND delivered_at IS NULL", ada).found);

    // A session with nothing queued is told to continue, and what is kept for a replay holds nothing.
    company.db.run("UPDATE sessions SET status='queued', token='t', active_prompt=NULL WHERE id=?", id);
    company.db.run("UPDATE notices SET delivered_at=? WHERE staff_id=?", now(), ada);
    auto again = company.db.tx(() => claim(company, company.sessions.get(id), me, n => false));
    assert(!again.firstRun && again.prompt == "Continue." && !again.dispatch.length && again.wake == [WakeCause.other]);
    assert(parseJsonString(company.sessions.get(id).active_prompt.get)["text"].type == Json.Type.null_);
}

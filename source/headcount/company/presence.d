/**
 * Who is doing what right now: each person's state, what they are working on, who an idle agent is waiting
 * on, and what its next turn would run with. Nothing here is stored; it is all read off sessions, tickets,
 * requests, messages and rest notes.
 *
 * The whole staff is read together. `Presence.everyone` runs a fixed handful of queries however many people
 * there are, and composes the rows in memory.
 */
module headcount.company.presence;

import core.time : Duration, hours, minutes;
import std.algorithm : any, canFind, filter, map;
import std.array : array;
import std.conv : to;
import std.datetime.systime : Clock, SysTime;
import std.datetime.timezone : UTC;
import std.regex : ctRegex, matchAll, matchFirst;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;
import vibe.data.serialization : embedNullable;

import headcount.agent : Access, Account, agentBackend, backendOf, Turn, Warmth;
import headcount.company : Company;
import headcount.company.roles : accessOf;
import headcount.company.runtimes : Effort, RuntimeExplanation;
import headcount.company.sessions : ModelMove, modelMove, ProviderStop, providerStop, switchState;
import headcount.company.types;
import headcount.db : DB, found, parseTime, timestamp;

/// What a person is doing.
enum Doing : string
{
    human = "human",
    retired = "retired",
    pausing = "pausing", /// paused by a person, but the turn in progress is still finishing
    paused = "paused",
    working = "working", /// mid-turn
    held = "held", /// has work queued, but its account is out of quota
    queued = "queued", /// about to start
    flagged = "flagged", /// stopped by its provider's safeguards, and waiting for a person to let it go on
    needsInput = "needs_input", /// has asked someone and is waiting on the answer
    failed = "failed", /// its last session failed and nothing has replaced it
    stopped = "stopped", /// finished a turn recently; wakes on the next notice
    sleeping = "sleeping", /// nothing for a long while, or no session at all
}

/// Why an idle agent is waiting on someone, strongest first.
enum WaitReason : string
{
    decision = "decision",
    assistance = "assistance",
    review = "review",
    signoff = "signoff",
    worker = "worker", /// it owns a ticket whose assignee is mid-turn
    question = "question", /// its latest message mentions someone who has not answered there since
}

struct Wait
{
    string who;
    bool who_paused;
    WaitReason why;
    string ref_;
    Nullable!string label, title;
    @embedNullable Nullable!string chat; /// the side conversation of a request
}

/// An agent's own stated reason for stopping, while it is still fresh.
struct Rest
{
    string category, reason;
    Nullable!string on, ticket;
    string at;
}

struct Seat
{
    string slug, title;
    PositionKind kind;
}

struct ModelInUse
{
    Nullable!string name, runtime;
    string source; /// "session" once a session holds it, "default" before
    Nullable!ModelWaiting pending; /// what the next turn runs on, while a switch waits for it
}

struct ModelWaiting
{
    Nullable!string name, runtime, account, effort;
}

struct StartError
{
    string reason;
    Nullable!string at;
}

/// One person as the team list shows them.
struct Person
{
    string handle, name;
    bool name_custom;
    string display;
    StaffKind kind;
    StaffStatus status;
    bool admin_retired;
    Seat[] positions;
    Doing state;
    bool live; /// has a session that is queued, running or idle
    Nullable!string held_until, since, finished_at, session, ticket, ticket_label, ticket_title;
    string now;
    Nullable!ModelInUse model;
    Nullable!ModelMove model_moved; /// its live session's client moved it to that model by itself
    Nullable!ProviderStop provider_stop; /// why its session is flagged
    Nullable!string account, effort, default_effort;
    Wait[] waiting;
    Nullable!Rest rest;
    Nullable!StartError start_error; /// why the host last could not start this agent, until a session starts
    Nullable!string network; /// the network the next turn gets
    Nullable!Warmth warmth;
}

private struct RestNote
{
    long id; // the note's own row; nothing refers to it
    StaffId staff_id;
    Nullable!SessionId session_id;
    Nullable!TicketId ticket_id;
    string category, reason;
    Nullable!string on_ref;
    long turns;
    string created_at;
}

private struct OpenAsk
{
    RequestId id;
    StaffId asker_id, to_id;
    string question;
    Nullable!ConversationId conversation_id;
    string kind;
}

private struct LastMessage
{
    MessageId id;
    StaffId author_id;
    ConversationId conversation_id;
    string body, title, status;
}

private enum DEEP_SLEEP = 30.minutes;
/// How long a worker sits idle on work in progress before it is asked why.
enum NUDGE_IDLE = 5.minutes;
/// How long a decision goes unanswered before whoever owes it is reminded.
enum DECISION_REMINDER = 4.hours;

/// A stored rest category as it is shown: older spellings fold into the current ones.
string restCategory(string category)
{
    import std.string : startsWith;

    if (category == "done-for-now") return "done";
    if (category.startsWith("waiting-on-") && category != "waiting-on-limit") return "waiting";
    return REST_CATEGORIES.any!(c => c[0] == category) ? category : "other";
}

/// The reasons an agent may give for stopping, in the order they are shown, each with what it asks of the agent.
immutable string[2][] REST_CATEGORIES = [
    ["waiting", "waiting on a named agent, review or decision; on is required"],
    ["blocked", "cannot go on; reason and who can resolve it (on=@x) required; sets your ticket to blocked"],
    ["needs-human", "a human must do something; use ask_assistance first (on=D-n)"],
    ["done", "nothing pending"],
    ["other", "anything else; free-text reason required"],
];

/// Why an agent is stopping with work still open.
struct Stopping
{
    StaffId by;
    SessionId session; /// the session it is said in; their live one when zero
    string category, reason;
    string on; /// who or what they wait on: @handle, D-n, T-n or C-n
    TicketId ticket; /// which of their tickets it is about, when they have several
}

// What a category needs said with it: a reason, and who or what is waited on.
private immutable string[3][] REST_NEEDS = [
    ["waiting", "", "name an agent (@handle), review ticket (T-n) or decision (D-n)"],
    ["blocked", "say what blocks you", `name who can resolve it, e.g. on="@riley"`],
    ["needs-human", "say what a human must do", ""],
    ["done", "", ""],
    ["other", "say why you stopped", ""],
];

/// A blocked ticket, with the reason its assignee last gave.
struct BlockedTicket
{
    string ticket, title, short_;
    Nullable!string assignee, owner;
    string since;
    Nullable!string reason, resolve;
    string now;
}

/// A live agent that went silent after a nudge and has left no rest note since.
struct SilentAgent
{
    Nullable!string who;
    string session;
    Nullable!string ticket, title, short_, owner;
    string since;
}

struct CategoryHelp
{
    string category, help;
}

struct CategoryCount
{
    string category;
    long week, total;
}

struct WeekCount
{
    string category;
    long count;
}

struct WeekOfStops
{
    string week;
    WeekCount[] counts;
}

struct ReasonCount
{
    string reason;
    long week, total;
}

struct Tally
{
    long week, total;
}

/// What is stuck now, and how often and why agents have stopped: the manager's view.
struct Stoppages
{
    BlockedTicket[] blocked;
    SilentAgent[] silent;
    CategoryHelp[] categories;
    CategoryCount[] counts;
    WeekOfStops[] weekly;
    ReasonCount[] otherReasons;
    Tally nudges, silents;
}

/// How the host's sweep words the summary of a session it ended itself.
enum SWEEP_SUMMARY = "Ended by the host after";

/// A ticket in a few words.
struct TicketBrief
{
    string ref_, title, short_;
    TicketStatus status;
}

/// A retired agent: what it was, when it stopped, how its last session ended and what it worked on.
struct Retired
{
    string handle, name;
    Nullable!string role, role_slug, ended_at;
    long sessions;
    Nullable!string summary;
    bool swept; /// the host ended its last session, not the agent
    TicketBrief[] worked, reviewed;
}

// Everything the rows are composed from, read once.
private final class Survey
{
    SysTime at;
    Staff[StaffId] staff;
    Staff[string] byHandle;
    Session[StaffId] live; // by staff: the latest queued, running or idle session
    Session[StaffId] last; // by staff: the latest session of any kind
    Session[][TicketId] onTicket; // live sessions by ticket
    Position[PositionId] positions;
    PositionId[][StaffId] seats; // by staff: position IDs, oldest seat first
    bool[StaffId] reviewers; // agents seated in a reviewer pool
    OpenAsk[][StaffId] asks; // by asker
    Ticket[] open;
    Ticket[TicketId] tickets; // every ticket met so far
    LastMessage[StaffId] lastMessage; // by author: their latest message, when it could be a pending question
    MessageId[string] latestIn; // "conversation:author" → that author's latest message there
    RestNote[StaffId] rest; // by staff, while fresh
    Account[AccountId] accounts;
    Turn[][SessionId] turns; // by session, newest first
}

final class Presence
{
    private Company company;
    private DB db;

    /**
     * Record why an agent is stopping. The note is fresh until their session finishes another turn, and is
     * shown on their waiting card meanwhile. A blocked agent names what blocks them and who can resolve it,
     * and their ticket in progress becomes blocked, which its owner hears as usual. Returns what was recorded.
     */
    string rest(Stopping p)
    {
        import std.algorithm : startsWith;
        import std.array : join;
        import std.regex : ctRegex, matchFirst, replaceAll, replaceFirst;
        import headcount.db : now;
        import std.string : strip;
        import headcount.company.events : Emit;
        import headcount.company.tickets : TicketPatch;

        return db.tx({
            const me = company.org.staff(p.by);
            auto known = REST_NEEDS.filter!(c => c[0] == p.category);
            if (known.empty) fail(`Unknown category "` ~ p.category ~ `". One of: ` ~ REST_CATEGORIES.map!(c => cast(string) c[0]).join(", ") ~ ".");
            const needsReason = known.front[1], needsOn = known.front[2];
            const reason = p.reason.replaceAll(ctRegex!`\s+`, " ").strip;
            if (reason.jsLength > LINE) fail("reason must be one terse line (max " ~ LINE.to!string ~ " chars, got " ~ reason.jsLength.to!string ~ ").");
            if (needsReason.length && !reason.length) fail(p.category ~ " needs a reason: " ~ needsReason);
            string on;
            const raw = p.on.strip;
            if (raw.length)
            {
                if (!raw.matchFirst(ctRegex!(`^@?[a-z0-9][a-z0-9_-]*$`, "i")).empty && raw.matchFirst(ctRegex!(`^[TDCV]-?\d+$`, "i")).empty)
                    on = "@" ~ company.org.staff(raw.replaceFirst(ctRegex!`^@`, "")).handle;
                else if (auto m = raw.matchFirst(ctRegex!(`^D-?(\d+)$`, "i"))) on = "D-" ~ company.requests.get(RequestId(m[1].to!long)).id.to!string;
                else on = company.links.label(company.links.resolve(raw));
            }
            if (needsOn.length && (p.category == "blocked" ? !on.startsWith("@") : !(on.startsWith("@") || on.startsWith("T-") || on.startsWith("D-"))))
                fail(p.category ~ " needs `on`: " ~ needsOn);
            Nullable!Session session = p.session ? Nullable!Session(company.sessions.get(p.session)) : company.sessions.active(me.id);
            auto own = db.list!Ticket("SELECT * FROM tickets WHERE assignee_id=? AND status NOT IN ('done','cancelled') ORDER BY id", me.id);
            Nullable!Ticket ticket;
            if (p.ticket)
            {
                ticket = company.tickets.get(p.ticket);
                if (ticket.get.assignee_id != Nullable!StaffId(me.id)) fail("T-" ~ ticket.get.id.to!string ~ " is not assigned to you: a rest note only speaks for your own work.");
            }
            else
            {
                auto theirs = own.filter!(t => !session.isNull && session.get.ticket_id == Nullable!TicketId(t.id));
                if (!theirs.empty) ticket = theirs.front;
                else if (own.length == 1) ticket = own[0];
            }
            const blocking = p.category == "blocked";
            if (blocking && ticket.isNull)
                fail(own.length ? "You are assigned several tickets: name the blocked one with `ticket` (" ~ own.map!(t => "T-" ~ t.id.to!string).join(", ") ~ ")."
                        : "blocked applies to a ticket you are working (in_progress), and you have none.");
            const name = ticket.isNull ? "" : "T-" ~ ticket.get.id.to!string;
            if (blocking && ticket.get.status != TicketStatus.inProgress && ticket.get.status != TicketStatus.blocked)
                fail("blocked applies to a ticket you are working (in_progress); " ~ name ~ " is " ~ cast(string) ticket.get.status ~ ".");
            const id = db.insert("INSERT INTO rest_notes (staff_id,session_id,ticket_id,category,reason,on_ref,turns,created_at) VALUES (?,?,?,?,?,?,?,?)", me.id,
                session.isNull ? Nullable!SessionId.init : Nullable!SessionId(session.get.id), ticket.isNull ? Nullable!TicketId.init : Nullable!TicketId(ticket.get.id), p.category,
                reason, on.length ? Nullable!string(on) : Nullable!string.init, session.isNull ? 0 : session.get.turns, now());
            const line = p.category ~ (on.length ? " on " ~ on : "") ~ (reason.length ? ": " ~ reason : "");
            string blocked;
            if (blocking)
            {
                if (ticket.get.status == TicketStatus.inProgress)
                {
                    company.tickets.update(ticket.get.id, me.id, TicketPatch(status: Nullable!TicketStatus(TicketStatus.blocked),
                        now: Nullable!string(excerpt("Blocked: " ~ reason ~ " (can resolve: " ~ on ~ ")", LINE))));
                    blocked = " " ~ name ~ " is now blocked and its owner has been told; set it back to in_progress yourself when you can go on.";
                }
                else blocked = " " ~ name ~ " was already blocked.";
                company.tickets.note(ticket.get.id, me.id, excerpt("Blocked on " ~ on ~ ": " ~ reason, 230));
            }
            company.events.emit(Emit(type: "rest.noted", entity: company.refer(me.id), actor: me.id,
                payload: Json(["note": Json(id), "category": Json(p.category), "ticket": ticket.isNull ? Json(null) : Json(ticket.get.id.value)]),
                summary: "@" ~ me.handle ~ " stopped" ~ (name.length ? " (" ~ name ~ ")" : "") ~ ": " ~ line));
            const hint = p.category == "needs-human" && !db.get("SELECT 1 FROM requests WHERE asker_id=? AND status='open' AND kind='assistance'", me.id).found
                ? " You have no open assistance request: use ask_assistance so a human gets a card with what to do and buttons to answer." : "";
            return "Rest note recorded: " ~ line ~ "." ~ blocked ~ hint ~ " Now end your turn.";
        });
    }

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    // For one person's row, what is only ever read about the person shown is read for them alone.
    private Survey survey(StaffId only = StaffId.init)
    {
        const whose = only ? "=" ~ only.to!string : null;
        auto s = new Survey;
        s.at = Clock.currTime(UTC());
        foreach (person; db.list!Staff("SELECT * FROM staff"))
        {
            s.staff[person.id] = person;
            s.byHandle[person.handle] = person;
        }
        foreach (x; db.list!Session("SELECT * FROM sessions WHERE status IN ('queued','running','idle') ORDER BY id"))
        {
            s.live[x.staff_id] = x; // the latest wins
            if (!x.ticket_id.isNull) s.onTicket[x.ticket_id.get] ~= x;
        }
        foreach (x; db.list!Session(only ? "SELECT * FROM sessions WHERE staff_id" ~ whose ~ " ORDER BY id DESC LIMIT 1"
            : "SELECT * FROM sessions WHERE id IN (SELECT MAX(id) FROM sessions GROUP BY staff_id)")) s.last[x.staff_id] = x;
        foreach (p; db.list!Position("SELECT * FROM positions")) s.positions[p.id] = p;
        foreach (row; db.all("SELECT staff_id, position_id FROM seats WHERE until IS NULL OR until>? ORDER BY id", company.org.seatMoment))
            s.seats[StaffId(row["staff_id"].get!long)] ~= PositionId(row["position_id"].get!long);
        foreach (staffId, held; s.seats)
            if (held.any!(id => s.positions[id].kind == PositionKind.worker && s.positions[id].slug.canFind("review"))) s.reviewers[staffId] = true;
        foreach (ask; db.list!OpenAsk("SELECT id, asker_id, to_id, question, conversation_id, kind FROM requests WHERE status='open' ORDER BY id")) s.asks[ask.asker_id] ~= ask;
        s.open = db.list!Ticket("SELECT * FROM tickets WHERE status NOT IN ('done','cancelled') ORDER BY id");
        foreach (t; s.open) s.tickets[t.id] = t;
        // The ticket each person's latest session was on is shown beside them, long after it closed.
        if (only)
        {
            if (auto last = only in s.last)
                if (!last.ticket_id.isNull && last.ticket_id.get !in s.tickets) s.tickets[last.ticket_id.get] = company.tickets.get(last.ticket_id.get);
        }
        else
            foreach (t; db.list!Ticket("SELECT * FROM tickets WHERE status IN ('done','cancelled')
                AND id IN (SELECT ticket_id FROM sessions WHERE id IN (SELECT MAX(id) FROM sessions GROUP BY staff_id))")) s.tickets[t.id] = t;
        // Each agent's latest message inside the company, kept only when it is in an open conversation and mentions someone.
        foreach (m; db.list!LastMessage(`SELECT m.id, m.author_id, m.conversation_id, m.body, c.title, c.status FROM messages m JOIN conversations c ON c.id=m.conversation_id
                WHERE m.id IN (SELECT (SELECT MAX(id) FROM messages WHERE author_id=s.id AND conversation_id NOT IN (SELECT conversation_id FROM peer_chats)) FROM staff s WHERE s.kind='agent' AND s.status<>'retired'`
                ~ (only ? " AND s.id" ~ whose : "") ~ ")"))
            if (m.status == "open" && m.body.canFind('@')) s.lastMessage[m.author_id] = m;
        if (s.lastMessage.length)
        {
            import std.algorithm : sort, uniq;
            import std.array : join;

            auto conversations = s.lastMessage.byValue.map!(m => m.conversation_id).array.sort.uniq.map!(id => id.to!string).array;
            foreach (row; db.all("SELECT conversation_id c, author_id a, MAX(id) mx FROM messages WHERE conversation_id IN (" ~ conversations.join(",") ~ ") GROUP BY conversation_id, author_id"))
                s.latestIn[row["c"].get!long.to!string ~ ":" ~ row["a"].get!long.to!string] = MessageId(row["mx"].get!long);
        }
        // A rest note counts while it was written in the agent's live session and that session has finished no turn since.
        foreach (note; db.list!RestNote(only ? "SELECT * FROM rest_notes WHERE staff_id" ~ whose ~ " ORDER BY id DESC LIMIT 1"
            : "SELECT * FROM rest_notes WHERE id IN (SELECT MAX(id) FROM rest_notes GROUP BY staff_id)"))
        {
            auto x = note.staff_id in s.live;
            if (x !is null && !note.session_id.isNull && note.session_id.get == x.id && x.turns <= note.turns + 1) s.rest[note.staff_id] = note;
        }
        foreach (a; company.accounts.all) s.accounts[a.id] = a;
        return s;
    }

    // The last turns of every session a row will show warmth for. One short indexed read per session: ranking
    // every turn of all of them in one statement reads each session's whole history to keep twenty rows.
    private void readTurns(Survey s, SessionId[] sessions)
    {
        import std.array : join;

        if (!sessions.length) return;
        struct Row
        {
            SessionId session_id;
            Nullable!string runtime;
            string at;
            Nullable!string started_at, last_call_at;
            Nullable!long tokens_in, tokens_out, cache_read, cache_write, cache_write_5m, cache_write_1h, context_tokens;
        }

        Turn[] read(SessionId session)
        {
            Turn[] turns;
            foreach (r; db.list!Row("SELECT session_id, runtime, at, started_at, last_call_at, tokens_in, tokens_out, cache_read, cache_write, cache_write_5m, cache_write_1h,
                context_tokens FROM ledger WHERE session_id=? ORDER BY id DESC LIMIT 20", session))
                turns ~= Turn(r.runtime, r.at, r.started_at, r.last_call_at, r.tokens_in, r.tokens_out, r.cache_read, r.cache_write, r.cache_write_5m, r.cache_write_1h,
                    r.context_tokens);
            return turns;
        }

        foreach (session; sessions)
        {
            auto turns = db.derive("recent turns", () => read(session), session);
            if (turns.length) s.turns[session] = turns;
        }
    }

    private Nullable!Warmth warmthOf(Survey s, const Session x)
    {
        auto turns = x.id in s.turns;
        if (turns is null || !turns.length) return Nullable!Warmth.init;
        auto calls = (*turns).filter!(t => t.madeCall).array;
        const runtime = (calls.length ? calls[0] : (*turns)[0]).runtime.get("claude");
        const known = agentBackend(runtime);
        const backend = known is null ? agentBackend("claude") : known;
        if (!calls.length)
        {
            Warmth unknown = {runtime: backend.id, note: "No turn of this session is known to have reached the model."};
            return Nullable!Warmth(unknown);
        }
        auto account = x.account_id.isNull ? null : x.account_id.get in s.accounts;
        return Nullable!Warmth(backend.cacheWarmth(calls, account is null ? backend.defaultKind : account.kind, s.at));
    }

    /// An estimate of whether a session's prompt cache is still held. Null when it has finished no turn.
    Nullable!Warmth warmth(SessionId sessionId)
    {
        auto s = new Survey;
        s.at = Clock.currTime(UTC());
        foreach (a; company.accounts.all) s.accounts[a.id] = a;
        readTurns(s, [sessionId]);
        return warmthOf(s, company.sessions.get(sessionId));
    }

    private Ticket ticket(Survey s, TicketId id)
    {
        if (auto known = id in s.tickets) return *known;
        return s.tickets[id] = company.tickets.get(id);
    }

    private Person compose(Survey s, const Staff p, bool badge)
    {
        const seats = s.seats.get(p.id, null);
        Person row = {
            handle: p.handle, name: p.name, name_custom: p.name_custom != 0, display: displayName(s, p), kind: p.kind, status: p.status,
            admin_retired: !p.admin_retired_at.isNull, positions: seats.map!(id => Seat(s.positions[id].slug, s.positions[id].title, s.positions[id].kind)).array,
        };
        if (p.kind == StaffKind.human)
        {
            row.state = Doing.human;
            return row;
        }

        auto live = p.id in s.live, last = p.id in s.last;
        const retired = p.status == StaffStatus.retired;
        auto shown = retired ? last : live; // whose ticket the row shows
        // What a queued session waits for is judged as the host will judge it: on the account and model its next turn would use.
        bool waits;
        Nullable!string heldUntil;
        if (live !is null && live.status == SessionStatus.queued)
        {
            import headcount.agent.selection : knownExhaustion;

            const target = company.handovers.dispatchTarget(*live);
            if (!target.account.isNull)
            {
                const hold = company.accounts.pause(target.account.get, target.model.get(null));
                if (!hold.isNull)
                {
                    waits = true;
                    heldUntil = hold.get.until;
                }
                else
                {
                    // A session pinned to its account and model waits out a window it is known to have used up.
                    Json pinned;
                    try pinned = parseJsonString(live.switch_json.get("{}"));
                    catch (Exception) pinned = Json.emptyObject;
                    if (pinned.type == Json.Type.object && pinned["explicit"].type == Json.Type.bool_ && pinned["explicit"].get!bool
                        && (pinned["pending"].type == Json.Type.undefined || pinned["pending"].type == Json.Type.null_))
                    {
                        const spent = knownExhaustion(target.account.get, target.model.get(null), s.at);
                        if (!spent.isNull)
                        {
                            waits = true;
                            heldUntil = spent.get.resets_at;
                        }
                    }
                }
            }
        }
        const asking = s.asks.get(p.id, null).length > 0;
        const running = live !is null && live.status == SessionStatus.running;
        if (!retired && last !is null) row.provider_stop = providerStop(live !is null ? *live : *last);
        row.state = retired ? Doing.retired
            : p.status == StaffStatus.paused ? (running ? Doing.pausing : Doing.paused)
            : running ? Doing.working
            : !row.provider_stop.isNull ? Doing.flagged
            : waits ? Doing.held
            : live !is null && live.status == SessionStatus.queued ? Doing.queued
            : asking ? Doing.needsInput
            : live is null && last !is null && last.status == SessionStatus.failed ? Doing.failed
            : live !is null && !parseTime(live.updated_at).isNull && s.at - parseTime(live.updated_at).get < DEEP_SLEEP ? Doing.stopped
            : Doing.sleeping;
        row.live = live !is null;
        row.held_until = heldUntil;
        if (last !is null)
        {
            row.since = last.updated_at;
            row.session = "S-" ~ last.id.to!string;
            if (retired) row.finished_at = last.ended_at.isNull ? Nullable!string(last.updated_at) : last.ended_at;
        }
        if (shown !is null && !shown.ticket_id.isNull)
        {
            const work = ticket(s, shown.ticket_id.get);
            row.ticket = "T-" ~ work.id.to!string;
            row.ticket_label = shortLabel(work.title, work.label);
            row.ticket_title = work.title;
            row.now = work.now;
        }

        // What it runs with: the session's own settings once it has one, else what a fresh one would resolve to.
        auto held = live !is null ? live : retired ? last : null;
        Nullable!RuntimeExplanation preview;
        if (held is null) preview = company.runtimes.explain(Nullable!Staff(cast() p));
        row.model = !preview.isNull ? ModelInUse(preview.get.model, Nullable!string(preview.get.provider), "default") : ModelInUse(held.model, held.runtime, "session");
        if (live !is null) row.model_moved = modelMove(*live);
        auto role = held !is null && !held.position_id.isNull ? Nullable!Position(s.positions[held.position_id.get])
            : seats.length ? Nullable!Position(s.positions[seats[0]]) : Nullable!Position.init;
        if (live !is null) row.model.get.pending = waitingModel(p, *live, role);
        if (badge)
        {
            row.account = held !is null && !held.account_id.isNull && held.account_id.get in s.accounts ? Nullable!string(s.accounts[held.account_id.get].name)
                : !preview.isNull ? preview.get.account : Nullable!string.init;
            Nullable!string value, standard;
            if (running) dispatchedEffort(live.active_prompt, value, standard);
            else if (!preview.isNull || (held !is null && !held.runtime.isNull && row.live))
            {
                const e = !preview.isNull ? company.runtimes.preview(p, preview.get) : sessionEffort(s, p, *held, role);
                value = e.value;
                standard = e.default_effort;
            }
            row.effort = value.isNull ? standard : value;
            row.default_effort = standard;
        }
        row.waiting = waitingFor(s, p, row.state);
        if (idle(row.state))
            if (auto note = p.id in s.rest)
                row.rest = Rest(restCategory(note.category), note.reason, note.on_ref, note.ticket_id.isNull ? Nullable!string.init : Nullable!string("T-" ~ note.ticket_id.get.to!string),
                    note.created_at);
        if (!p.start_error.isNull && p.start_error.get.length) row.start_error = StartError(p.start_error.get, p.start_error_at);
        row.network = networkLabel(row.model.get.runtime, accessOf(p, role));
        if (held !is null) row.warmth = warmthOf(s, *held);
        return row;
    }

    // Workers are named "Coder · T-37 <ticket title>" or "... <label>": show the short form either way, without renaming anyone.
    private string displayName(Survey s, const Staff p)
    {
        if (p.name_custom) return p.name;
        auto m = p.name.matchFirst(ctRegex!`^(.+ · T-(\d+)) .+?( \(#\d+\))?$`);
        if (m.empty) return p.name;
        const id = TicketId(m[2].to!long);
        if (auto known = id in s.tickets) return m[1] ~ " " ~ shortLabel(known.title, known.label) ~ m[3];
        auto t = db.get("SELECT title, label FROM tickets WHERE id=?", id);
        if (!t.found) return p.name;
        const label = t["label"].type == Json.Type.string ? Nullable!string(t["label"].get!string) : Nullable!string.init;
        return m[1] ~ " " ~ shortLabel(t["title"].get!string, label) ~ m[3];
    }

    // The effort a running turn was dispatched with, as its prompt recorded it.
    private static void dispatchedEffort(Nullable!string activePrompt, out Nullable!string value, out Nullable!string standard)
    {
        if (activePrompt.isNull) return;
        try
        {
            const effort = parseJsonString(activePrompt.get)["effort"];
            if (effort.type != Json.Type.object) return;
            if (effort["value"].type == Json.Type.string) value = effort["value"].get!string;
            if (effort["default_effort"].type == Json.Type.string) standard = effort["default_effort"].get!string;
        }
        catch (Exception)
        {
            // an unreadable prompt records no effort
        }
    }

    private Effort sessionEffort(Survey s, const Staff p, const Session x, Nullable!Position role)
    {
        bool backendDefault;
        if (!x.switch_json.isNull)
        {
            try backendDefault = parseJsonString(x.switch_json.get)["backend_default"].type == Json.Type.bool_;
            catch (Exception) backendDefault = false;
        }
        auto account = !x.account_id.isNull && x.account_id.get in s.accounts ? Nullable!Account(s.accounts[x.account_id.get]) : Nullable!Account.init;
        return company.runtimes.effort(p, role, account, x.model, x.runtime.get("claude"), x.effort, backendDefault);
    }

    // What a session's next turn runs on once the switch that waits for it is made. Null where the host would refuse it.
    private Nullable!ModelWaiting waitingModel(const Staff p, const Session x, Nullable!Position role)
    {
        auto to = company.handovers.waitingTarget(x);
        if (to.isNull || company.control.swapRefusal(x, to.get).length) return Nullable!ModelWaiting.init;
        const asked = switchState(x)["pending"]["effort"];
        auto effort = company.runtimes.effort(p, role, to.get.account, to.get.model, to.get.provider,
            asked.type == Json.Type.string ? Nullable!string(asked.get!string) : Nullable!string.init, to.get.model.isNull);
        ModelWaiting next = {name: to.get.model, runtime: Nullable!string(to.get.provider),
            account: to.get.account.isNull ? Nullable!string.init : Nullable!string(to.get.account.get.name),
            effort: effort.value.isNull ? effort.default_effort : effort.value};
        return Nullable!ModelWaiting(next);
    }

    private static string networkLabel(Nullable!string runtime, const Access may)
    {
        const known = agentBackend(runtime.get("claude"));
        const backend = known is null ? agentBackend("claude") : known;
        return backend.network(may).label;
    }

    private static bool idle(Doing state) => state == Doing.stopped || state == Doing.sleeping || state == Doing.needsInput;

    /**
     * Who an idle agent is waiting on, strongest first: whoever must answer its open requests; the reviewers
     * and owner of its ticket in review; the worker mid-turn on a ticket it owns; and, weakest, anyone its
     * latest message mentions who has not posted in that conversation since.
     */
    private Wait[] waitingFor(Survey s, const Staff p, Doing state)
    {
        if (p.kind != StaffKind.agent || !idle(state)) return null;
        Wait[] waits;
        void add(StaffId id, WaitReason why, string reference, Nullable!string label, Nullable!string title, Nullable!string chat = Nullable!string.init)
        {
            auto other = id in s.staff;
            if (other is null || id == p.id || other.status == StaffStatus.retired) return;
            const who = "@" ~ other.handle;
            if (waits.any!(w => w.who == who && (w.ref_ == reference || why == WaitReason.question))) return;
            waits ~= Wait(who, other.status == StaffStatus.paused, why, reference, label, title, chat);
        }

        void onTicket(StaffId id, WaitReason why, const Ticket t)
        {
            add(id, why, "T-" ~ t.id.to!string, Nullable!string(shortLabel(t.title, t.label)), Nullable!string(t.title));
        }

        foreach (ask; s.asks.get(p.id, null))
            add(ask.to_id, ask.kind == "assistance" ? WaitReason.assistance : WaitReason.decision, "D-" ~ ask.id.to!string, Nullable!string.init, Nullable!string(ask.question),
                ask.conversation_id.isNull ? Nullable!string.init : Nullable!string("C-" ~ ask.conversation_id.get.to!string));
        // A worker whose ticket is closed is only waiting to be told to end its session: nothing more to show.
        auto live = p.id in s.live;
        if (live is null || (!live.ticket_id.isNull && !s.open.any!(t => t.id == live.ticket_id.get))) return waits;
        foreach (t; s.open)
        {
            if ((t.status != TicketStatus.review && t.status != TicketStatus.signedOff) || !(t.assignee_id.get(StaffId.init) == p.id || live.ticket_id.get(TicketId.init) == t.id)) continue;
            if (t.status == TicketStatus.review && p.id !in s.reviewers)
                foreach (x; s.onTicket.get(t.id, null))
                    if (x.staff_id in s.reviewers) onTicket(x.staff_id, WaitReason.review, t);
            if (!t.owner_id.isNull) onTicket(t.owner_id.get, WaitReason.signoff, t);
        }
        foreach (t; s.open)
        {
            if (t.owner_id.get(StaffId.init) != p.id || t.assignee_id.isNull || t.assignee_id.get == p.id || (t.status != TicketStatus.open && t.status != TicketStatus.inProgress)) continue;
            if (s.onTicket.get(t.id, null).any!(x => x.staff_id == t.assignee_id.get && (x.status == SessionStatus.queued || x.status == SessionStatus.running)))
                onTicket(t.assignee_id.get, WaitReason.worker, t);
        }
        if (auto m = p.id in s.lastMessage)
        {
            string[] seen;
            foreach (mention; m.body.matchAll(ctRegex!`@([a-z0-9][a-z0-9_-]*)`))
            {
                // Looked at here and not by the pattern: built with LDC, a ctRegex that looks behind or ahead never frees the memory it does so with.
                if (partOfAddress(mention.pre) || seen.canFind(mention[1])) continue;
                seen ~= mention[1];
                auto other = mention[1] in s.byHandle;
                if (other !is null && s.latestIn.get(m.conversation_id.to!string ~ ":" ~ other.id.to!string, MessageId.init) < m.id)
                    add(other.id, WaitReason.question, "C-" ~ m.conversation_id.to!string, Nullable!string.init, Nullable!string(m.title));
            }
        }
        return waits;
    }

    // ── what the passing of time calls for ──

    private static struct Nudgeable
    {
        Session session;
        TicketId work; // the ticket it has in progress
    }

    // Idle workers worth a look: a temporary worker's live session untouched for `idle`, with unblocked work in progress,
    // no fresh rest note, no open request, and no notice of work on its way, which would wake it anyway.
    private Nudgeable[] nudgeable(Duration idle, SessionId only = SessionId.init)
    {
        import headcount.company.events : BROADCAST_TYPE;
        import headcount.notices : awarenessNoticeSql, QUIET_TYPES;

        const at = Clock.currTime(UTC());
        Nudgeable[] found;
        foreach (x; db.list!Session("SELECT x.* FROM sessions x JOIN staff s ON s.id=x.staff_id
            WHERE x.status='idle' AND x.updated_at<? AND s.kind='agent' AND s.status='active' AND s.manager_id IS NOT NULL AND (?=0 OR x.id=?)
              AND x.id=(SELECT MAX(y.id) FROM sessions y WHERE y.staff_id=s.id AND y.status IN ('queued','running','idle'))
              AND EXISTS (SELECT 1 FROM seats st WHERE st.staff_id=s.id AND (st.until IS NULL OR st.until>?))
              AND NOT EXISTS (SELECT 1 FROM seats st JOIN positions p ON p.id=st.position_id WHERE st.staff_id=s.id AND (st.until IS NULL OR st.until>?) AND p.kind<>'worker')
              AND EXISTS (SELECT 1 FROM tickets t WHERE t.assignee_id=s.id AND t.status='in_progress' AND NOT " ~ UNFINISHED_DEPENDENCY ~ ")
              AND NOT EXISTS (SELECT 1 FROM rest_notes r WHERE r.staff_id=s.id AND r.session_id=x.id AND x.turns<=r.turns+1)
              AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.asker_id=s.id AND r.status='open')
              AND NOT EXISTS (SELECT 1 FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=s.id AND n.delivered_at IS NULL
                              AND NOT " ~ awarenessNoticeSql(QUIET_TYPES ~ BROADCAST_TYPE) ~ ")
            ORDER BY x.id", (at - idle).timestamp, only.value, only.value, at.timestamp, at.timestamp))
        {
            if (!providerStop(x).isNull) continue; // it waits for a person
            auto own = db.all("SELECT t.id FROM tickets t WHERE t.assignee_id=? AND t.status='in_progress' AND NOT " ~ UNFINISHED_DEPENDENCY ~ " ORDER BY t.id", x.staff_id)
                .map!(row => TicketId(row["id"].get!long)).array;
            found ~= Nudgeable(x, !x.ticket_id.isNull && own.canFind(x.ticket_id.get) ? x.ticket_id.get : own[0]);
        }
        return found;
    }

    /**
     * Ask idle workers why they stopped. One who has sat idle for `idle` with work in progress and nothing
     * saying why is nudged, as an ordinary notice, so it wakes once. One who was nudged, has finished a turn
     * since, and still gave no reason is reported to the ticket's owner, or else to its managers, once. The
     * next rest note starts the cycle again. An agent visibly waiting on someone is left alone. Returns what
     * was done, a line each.
     */
    string[] nudge(Duration idle = NUDGE_IDLE)
    {
        import headcount.company.events : Emit;

        auto candidates = nudgeable(idle);
        if (!candidates.length) return null;
        auto seen = survey();
        string[] lines;
        foreach (c; candidates)
        {
            auto me = c.session.staff_id in seen.staff;
            if (me is null || waitingFor(seen, *me, Doing.stopped).length) continue;
            const name = "[S-" ~ c.session.id.to!string ~ "] ";
            try
            {
                // Looked at again as it is acted on: a rest note, a pause, a prompt, a notice of work or a new reason to wait written meanwhile holds it off.
                const step = db.tx(() => nudgeOne(c.session.id, idle));
                if (step.length) lines ~= name ~ step;
            }
            catch (Exception e) lines ~= name ~ "nudge failed: " ~ e.msg;
        }
        return lines;
    }

    private string nudgeOne(SessionId id, Duration idle)
    {
        import headcount.company.events : Emit;

        auto still = nudgeable(idle, id);
        if (!still.length) return null;
        const x = still[0].session;
        const me = company.org.staff(x.staff_id);
        const t = company.tickets.get(still[0].work);
        if (waitingFor(survey(me.id), me, Doing.stopped).length) return null;
        const work = " (T-" ~ t.id.to!string ~ ")";
        auto note = db.get("SELECT created_at FROM rest_notes WHERE staff_id=? ORDER BY id DESC LIMIT 1", me.id);
        auto nudged = db.get("SELECT id, created_at, payload FROM events WHERE type='staff.nudged' AND entity_type='session' AND entity_id=? ORDER BY id DESC LIMIT 1", x.id);
        if (!nudged.found || (note.found && note["created_at"].get!string >= nudged["created_at"].get!string))
        {
            company.events.emit(Emit(type: "staff.nudged", entity: company.refer(x.id), notify: [me.id], payload: Json(["turns": Json(x.turns), "ticket": Json(t.id.value)]),
                summary: "You have been idle over " ~ NUDGE_IDLE.total!"minutes".to!string ~ " minutes with T-" ~ t.id.to!string ~ " in progress and nothing saying why. If you can carry on, do. "
                    ~ "Otherwise record why with rest_note before ending your turn: waiting (on required: @agent, T-review or D-decision), blocked (reason, plus who can resolve it with `on`), "
                    ~ "needs-human (ask_assistance first), done (nothing pending) or other (reason required)."));
            return "nudged for a rest note" ~ work;
        }
        long turnsThen;
        try
        {
            const turns = parseJsonString(nudged["payload"].get!string)["turns"];
            if (turns.type == Json.Type.int_) turnsThen = turns.get!long;
        }
        catch (Exception) {}
        // The nudge has not been answered by a turn yet, or its silence was already reported.
        if (x.turns <= turnsThen) return null;
        if (db.get("SELECT 1 FROM events WHERE type='staff.silent' AND entity_type='session' AND entity_id=? AND id>?", x.id, nudged["id"].get!long).found) return null;
        StaffId[] told = !t.owner_id.isNull && t.owner_id.get != me.id ? [StaffId(t.owner_id.get.value)] : company.org.managersOf(me).map!(m => m.id).array;
        company.events.emit(Emit(type: "staff.silent", entity: company.refer(x.id), notify: told, project_id: t.project_id,
            payload: Json(["staff": Json(me.id.value), "ticket": Json(t.id.value), "nudge": nudged["id"]]),
            summary: "@" ~ me.handle ~ " is idle on T-" ~ t.id.to!string ~ ` "` ~ excerpt(t.title, 80) ~ `" and gave no reason after a nudge. Ask them in a conversation, or check the ticket and their session.`));
        company.tickets.note(t.id, me.id, "Idle with no rest note after a nudge; owner told (S-" ~ x.id.to!string ~ ")");
        return "silent after a nudge: owner told" ~ work;
    }

    /**
     * The slow reminders: a ticket past its due date, a ticket in progress with a day of no activity, and a
     * decision unanswered for hours. Each is said again once a day while it stays so. The days are counted
     * from when the quiet began, not from the last reminder, so a scan that ran late says it once for the
     * latest day and never catches up in a burst. Returns how many were sent.
     */
    size_t remind(SysTime at = Clock.currTime(UTC()))
    {
        import core.time : days, hours;
        import std.algorithm : max, startsWith;
        import headcount.company.events : Delivery, Emit;

        auto seen = survey();
        seen.at = at;
        SysTime[string] last;
        foreach (row; db.all("SELECT type, entity_type, entity_id, MAX(created_at) at FROM events
                WHERE type IN ('clock.ticket_overdue','clock.ticket_stalled','clock.decision_unanswered') GROUP BY type, entity_type, entity_id"))
        {
            const said = parseTime(row["at"].get!string);
            if (!said.isNull) last[row["type"].get!string ~ ":" ~ row["entity_type"].get!string ~ ":" ~ row["entity_id"].get!long.to!string] = said.get;
        }
        bool due(string type, string kind, long id, Nullable!SysTime first)
        {
            if (first.isNull || at < first.get) return false;
            const latest = first.get + ((at - first.get) / 1.days).days;
            auto said = type ~ ":" ~ kind ~ ":" ~ id.to!string in last;
            return said is null || *said < latest;
        }

        static SysTime later(Nullable!SysTime a, Nullable!SysTime b) => a.isNull ? b.get(SysTime.init) : b.isNull ? a.get : max(a.get, b.get);
        SysTime[long] activity;
        foreach (row; db.all("SELECT ticket_id id, MAX(created_at) at FROM ticket_log GROUP BY ticket_id
                UNION ALL SELECT owner_id id, MAX(updated_at) at FROM items WHERE owner_type='ticket' GROUP BY owner_id"))
        {
            if (row["at"].type != Json.Type.string) continue;
            const id = row["id"].get!long;
            const moved = parseTime(row["at"].get!string);
            if (!moved.isNull && (id !in activity || activity[id] < moved.get)) activity[id] = moved.get;
        }
        bool active(StaffId id)
        {
            auto person = id in seen.staff;
            return person !is null && person.status == StaffStatus.active;
        }

        Emit[] reminders;
        foreach (t; seen.open)
        {
            auto assignee = t.assignee_id.isNull ? null : t.assignee_id.get in seen.staff;
            if (assignee !is null && assignee.status == StaffStatus.paused) continue;
            StaffId[] told;
            if (!t.owner_id.isNull) told = [StaffId(t.owner_id.get.value)];
            else if (assignee !is null) told = company.org.managersOf(*assignee).map!(m => m.id).array;
            told = told.filter!(id => active(id)).array;
            if (!told.length) continue;
            const name = "T-" ~ t.id.to!string ~ ` "` ~ t.title ~ `"`;
            Emit about(string type, string summary) => Emit(type: type, entity: company.refer(t.id), notify: told, project_id: t.project_id, tags: company.tags.of(company.refer(t.id)),
                delivery: Delivery.batched, summary: summary);
            if (!t.due_at.isNull && due("clock.ticket_overdue", "ticket", t.id.value, parseTime(t.due_at.get)))
                reminders ~= about("clock.ticket_overdue", name ~ " is overdue (due " ~ t.due_at.get ~ "). Check its priority and next step.");
            auto changed = parseTime(t.updated_at);
            if (auto moved = t.id.value in activity) changed = later(changed, Nullable!SysTime(*moved));
            if (t.status != TicketStatus.inProgress || changed.isNull || !due("clock.ticket_stalled", "ticket", t.id.value, Nullable!SysTime(changed.get + 1.days))) continue;
            // An assignee who has said what it waits on, or visibly waits on someone, has not stalled.
            if (assignee !is null)
            {
                auto session = assignee.id in seen.live;
                if (session is null || session.status == SessionStatus.idle)
                {
                    if (waitingFor(seen, *assignee, session is null ? Doing.stopped : Doing.sleeping).length) continue;
                    if (auto note = assignee.id in seen.rest)
                    {
                        const why = restCategory(note.category);
                        if (why.startsWith("waiting") || why == "blocked" || why == "needs-human") continue;
                    }
                }
            }
            reminders ~= about("clock.ticket_stalled", name ~ " has had no ticket activity for 24 hours. Check with its assignee and record the next step.");
        }
        foreach (r; db.all("SELECT r.id, r.to_id, r.question, r.conversation_id, r.created_at, (SELECT MAX(created_at) FROM messages WHERE conversation_id=r.conversation_id) last_post
                FROM requests r WHERE r.status='open' AND r.kind='decision'"))
        {
            const to = StaffId(r["to_id"].get!long);
            const changed = later(parseTime(r["created_at"].get!string), r["last_post"].type == Json.Type.string ? parseTime(r["last_post"].get!string) : Nullable!SysTime.init);
            if (!active(to) || !due("clock.decision_unanswered", "request", r["id"].get!long, Nullable!SysTime(changed + DECISION_REMINDER))) continue;
            const name = "D-" ~ r["id"].get!long.to!string;
            reminders ~= Emit(type: "clock.decision_unanswered", entity: company.refer(RequestId(r["id"].get!long)), notify: [to],
                summary: name ~ " still needs your decision: " ~ r["question"].get!string ~ (r["conversation_id"].type == Json.Type.int_ ? " (C-" ~ r["conversation_id"].get!long.to!string ~ ")" : "")
                    ~ ". Read its current version with decision_get, then answer with decision_answer.");
        }
        if (reminders.length)
            db.tx({
                foreach (e; reminders) company.events.emit(e);
            });
        return reminders.length;
    }

    private SessionId[] sessionsShown(Survey s, const Staff[] people)
    {
        SessionId[] ids;
        foreach (p; people)
        {
            if (p.kind != StaffKind.agent) continue;
            auto held = p.id in s.live;
            if (held is null && p.status == StaffStatus.retired) held = p.id in s.last;
            if (held !is null) ids ~= held.id;
        }
        return ids;
    }

    /// How much is stuck: blocked tickets, plus live agents that went silent after a nudge and have left no rest note since.
    long stopped()
    {
        return db.get(`SELECT (SELECT COUNT(*) FROM tickets WHERE status='blocked')
            + (SELECT COUNT(*) FROM events e WHERE e.type='staff.silent'
                AND e.id=(SELECT MAX(id) FROM events WHERE type='staff.silent' AND entity_type='session' AND entity_id=e.entity_id)
                AND EXISTS (SELECT 1 FROM sessions x WHERE x.id=e.entity_id AND x.status IN ('idle','queued','running'))
                AND NOT EXISTS (SELECT 1 FROM rest_notes r WHERE r.session_id=e.entity_id AND r.created_at>=e.created_at)) n`)["n"].get!long;
    }

    /// The retired agents, the most recently ended first.
    Retired[] graveyard(long limit = 200)
    {
        import std.string : startsWith;

        static struct Gone
        {
            StaffId id;
            string handle, name;
            Nullable!string ended, role, role_slug;
            long sessions;
            Nullable!string summary, error;
        }

        // One read for all of them: their latest seat, how many sessions they ran and how the last one ended.
        auto gone = db.list!Gone("SELECT s.id, s.handle, s.name,
                (SELECT MAX(COALESCE(x.ended_at, x.updated_at)) FROM sessions x WHERE x.staff_id=s.id) ended,
                (SELECT p.title FROM seats st JOIN positions p ON p.id=st.position_id WHERE st.staff_id=s.id ORDER BY st.id DESC LIMIT 1) role,
                (SELECT p.slug FROM seats st JOIN positions p ON p.id=st.position_id WHERE st.staff_id=s.id ORDER BY st.id DESC LIMIT 1) role_slug,
                (SELECT COUNT(*) FROM sessions x WHERE x.staff_id=s.id) sessions,
                (SELECT x.summary FROM sessions x WHERE x.staff_id=s.id ORDER BY x.id DESC LIMIT 1) summary,
                (SELECT x.error FROM sessions x WHERE x.staff_id=s.id ORDER BY x.id DESC LIMIT 1) error
            FROM staff s WHERE s.status='retired' AND s.kind='agent' AND s.deleted_at IS NULL ORDER BY ended IS NULL, ended DESC, s.id DESC LIMIT ?", limit);
        if (!gone.length) return null;

        // The tickets each worked on, and those each reviewed, again in one read each.
        import std.array : join;

        const ids = gone.map!(g => g.id.to!string).join(",");
        TicketId[][StaffId] worked, reviewed;
        foreach (r; db.all("SELECT staff_id who, ticket_id id FROM sessions WHERE ticket_id IS NOT NULL AND staff_id IN (" ~ ids ~ ")
            UNION SELECT assignee_id, id FROM tickets WHERE assignee_id IN (" ~ ids ~ ") ORDER BY 2"))
            worked[StaffId(r["who"].get!long)] ~= TicketId(r["id"].get!long);
        foreach (r; db.all("SELECT DISTINCT reviewer_id who, owner_id id FROM items WHERE owner_type='ticket' AND reviewer_id IN (" ~ ids ~ ")"))
            reviewed[StaffId(r["who"].get!long)] ~= TicketId(r["id"].get!long);
        TicketBrief[TicketId] briefs;
        TicketId[] wanted;
        foreach (list; worked.byValue) wanted ~= list;
        foreach (list; reviewed.byValue) wanted ~= list;
        if (wanted.length)
            foreach (t; db.list!Ticket("SELECT * FROM tickets WHERE id IN (" ~ wanted.map!(id => id.to!string).join(",") ~ ")"))
                briefs[t.id] = TicketBrief("T-" ~ t.id.to!string, t.title, shortLabel(t.title, t.label), t.status);
        TicketBrief[] known(TicketId[] list) => list.filter!(id => id in briefs).map!(id => briefs[id]).array;

        Retired[] rows;
        foreach (g; gone)
        {
            const theirs = reviewed.get(g.id, null);
            Retired row = {
                handle: g.handle, name: g.name, role: g.role, role_slug: g.role_slug, ended_at: g.ended, sessions: g.sessions, summary: g.summary.isNull ? g.error : g.summary,
                swept: g.summary.get("").startsWith(SWEEP_SUMMARY), worked: known(worked.get(g.id, null).filter!(id => !theirs.canFind(id)).array), reviewed: known(theirs.dup),
            };
            rows ~= row;
        }
        return rows;
    }

    /// What is stuck, who is silent, and the counts of why agents stopped, this week and ever.
    Stoppages stoppages()
    {
        import core.time : days;
        import std.algorithm : sort;

        Nullable!string handle(Nullable!StaffId id)
        {
            const h = company.org.handleOf(id);
            return h is null ? Nullable!string.init : Nullable!string(h);
        }

        Stoppages s;
        static struct Why
        {
            TicketId ticket_id;
            string reason;
            Nullable!string on_ref;
        }

        // Each blocked ticket's latest "blocked" note, read once for all of them.
        Why[TicketId] why;
        foreach (r; db.list!Why("SELECT ticket_id, reason, on_ref FROM rest_notes WHERE id IN (SELECT MAX(r.id) FROM rest_notes r
            JOIN tickets t ON t.id=r.ticket_id WHERE t.status='blocked' AND r.category='blocked' GROUP BY r.ticket_id)")) why[r.ticket_id] = r;
        foreach (t; db.list!Ticket("SELECT * FROM tickets WHERE status='blocked' ORDER BY updated_at"))
        {
            auto note = t.id in why;
            s.blocked ~= BlockedTicket("T-" ~ t.id.to!string, t.title, shortLabel(t.title, t.label), handle(t.assignee_id), handle(t.owner_id), t.updated_at,
                note is null ? Nullable!string.init : Nullable!string(note.reason), note is null ? Nullable!string.init : note.on_ref, t.now);
        }

        static struct Silent
        {
            SessionId session_id;
            Nullable!StaffId staff_id;
            Nullable!TicketId ticket_id;
            string at;
        }

        foreach (r; db.list!Silent(`SELECT e.entity_id session_id, json_extract(e.payload,'$.staff') staff_id, json_extract(e.payload,'$.ticket') ticket_id, e.created_at at FROM events e
            WHERE e.type='staff.silent' AND e.id=(SELECT MAX(id) FROM events WHERE type='staff.silent' AND entity_type='session' AND entity_id=e.entity_id)
                AND EXISTS (SELECT 1 FROM sessions x WHERE x.id=e.entity_id AND x.status IN ('idle','queued','running'))
                AND NOT EXISTS (SELECT 1 FROM rest_notes r WHERE r.session_id=e.entity_id AND r.created_at>=e.created_at)
            ORDER BY e.id`))
        {
            auto row = SilentAgent(handle(r.staff_id), "S-" ~ r.session_id.to!string);
            row.since = r.at;
            auto t = r.ticket_id.isNull ? Nullable!Ticket.init : db.one!Ticket("SELECT * FROM tickets WHERE id=?", r.ticket_id.get);
            if (!t.isNull)
            {
                row.ticket = "T-" ~ t.get.id.to!string;
                row.title = t.get.title;
                row.short_ = shortLabel(t.get.title, t.get.label);
                row.owner = handle(t.get.owner_id);
            }
            s.silent ~= row;
        }

        const week = (Clock.currTime(UTC()) - 7.days).timestamp;
        static struct Stops
        {
            string bucket, category;
            long week, total;
        }

        // The folding of old category names into current ones happens here, not in SQL.
        long[string] thisWeek, ever;
        long[string][string] byWeek;
        string[] weeks, others;
        foreach (r; db.list!Stops("SELECT date(created_at,'weekday 0','-6 days') bucket, category, SUM(created_at>=?) week, COUNT(*) total
            FROM rest_notes GROUP BY bucket, category ORDER BY bucket DESC", week))
        {
            const category = restCategory(r.category);
            thisWeek[category] += r.week;
            ever[category] += r.total;
            if (!weeks.length || weeks[$ - 1] != r.bucket) weeks ~= r.bucket;
            byWeek[r.bucket][category] += r.total;
            if (category == "other" && !others.canFind(r.category)) others ~= r.category;
        }

        // Only "other" stops are listed by their reason, so only their reasons are grouped.
        static struct Reason
        {
            string reason;
            long week, total;
        }

        foreach (stored; others)
            foreach (r; db.list!Reason("SELECT reason, SUM(created_at>=?) week, COUNT(*) total FROM rest_notes WHERE category=? GROUP BY reason", week, stored))
            {
                const reason = r.reason.length ? r.reason : "[" ~ stored ~ ": no reason recorded]";
                auto prior = s.otherReasons.filter!(x => x.reason == reason);
                if (prior.empty) s.otherReasons ~= ReasonCount(reason, r.week, r.total);
                else
                {
                    prior.front.week += r.week;
                    prior.front.total += r.total;
                }
            }
        s.otherReasons.sort!((a, b) => a.total != b.total ? a.total > b.total : a.reason < b.reason);
        foreach (c; REST_CATEGORIES)
        {
            s.categories ~= CategoryHelp(c[0], c[1]);
            s.counts ~= CategoryCount(c[0], thisWeek.get(c[0], 0), ever.get(c[0], 0));
        }
        foreach (w; weeks) s.weekly ~= WeekOfStops(w, REST_CATEGORIES.map!(c => WeekCount(c[0], byWeek[w].get(c[0], 0))).array);

        Tally tally(string type)
        {
            auto r = db.get("SELECT COALESCE(SUM(created_at>=?),0) week, COUNT(*) total FROM events WHERE type=?", week, type);
            return Tally(r["week"].get!long, r["total"].get!long);
        }

        s.nudges = tally("staff.nudged");
        s.silents = tally("staff.silent");
        return s;
    }

    /// How many of the places for running turns are taken, and how many there are. All companies on a server share them.
    static struct Places
    {
        size_t taken, of;
    }

    /// Where the host says that; null where none runs in this process.
    Places delegate() places;

    /// Whether a host process is running this company's agents right now: it leaves a heartbeat every few seconds.
    bool hostAlive()
    {
        import core.time : seconds;
        import std.file : exists, readText;

        const path = db.context is null ? null : db.context.hostAlivePath;
        if (path is null || !path.exists) return false;
        try
        {
            const beat = parseJsonString(readText(path));
            if (beat["clean"].type == Json.Type.bool_ && beat["clean"].get!bool) return false;
            const at = parseTime(beat["at"].get!string);
            return !at.isNull && Clock.currTime(UTC()) - at.get < 15.seconds;
        }
        catch (Exception) return false;
    }

    /// Everyone on staff, retired or not, as the team list shows them.
    Person[] everyone()
    {
        return rows(company.org.staffList(true));
    }

    /// The same of only those who are here, or only those who have retired: in a company that has run for long, nearly everyone.
    Person[] everyone(bool retired)
    {
        return rows(company.org.staffList(retired).filter!(p => (p.status == StaffStatus.retired) == retired).array);
    }

    private Person[] rows(Staff[] people)
    {
        auto s = survey();
        readTurns(s, sessionsShown(s, people));
        return people.map!(p => compose(s, p, true)).array;
    }

    /// One person's row. `badge` adds the account and effort their next turn runs with.
    Person of(const Staff p, bool badge = false)
    {
        auto s = survey(p.id);
        readTurns(s, sessionsShown(s, [p]));
        return compose(s, p, badge);
    }
}

// Whether an `@` after this text is inside an address, as in `ada@example.com`, and names nobody.
private bool partOfAddress(const(char)[] before)
{
    import std.range.primitives : back;
    import std.uni : isAlphaNum;

    if (!before.length) return false;
    const last = before.back;
    return isAlphaNum(last) || last == '_' || last == '.';
}

unittest
{
    assert(partOfAddress("ada") && partOfAddress("a.") && partOfAddress("é") && partOfAddress("x_") && !partOfAddress("") && !partOfAddress("ask ") && !partOfAddress("(") && !partOfAddress("— "));
}

unittest
{
    import core.time : hours, seconds;

    import headcount.agent : AccountKind, Enforcement, NetworkAccess, Shell, WarmthState;
    import headcount.company.conversations : OpenConversation;
    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.company.requests : AskDecision;
    import headcount.company.roles : DefineRole;
    import headcount.company.tickets : CreateTicket;
    import headcount.db : now;

    alias S = Nullable!string;
    auto company = testCompany();
    scope (exit) company.db.close();
    company.runtimes.hostModels = null;
    company.accounts.hostAccount = null;
    company.accounts.registerMachineSignIns();
    const claude = company.accounts.get("claude").id;
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    const bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent)).id;
    company.roles.define(DefineRole(slug: "coder", title: S("Coder"), kind: Nullable!PositionKind(PositionKind.worker), account: S("claude"), model: S("opus-5"),
        network: Change!bool.set(false)));
    company.org.seat(ada, "coder");
    Person row(string handle) => company.presence.everyone.filter!(p => p.handle == handle).front;

    // A human is just a human; an agent with no session sleeps, and shows what a fresh session would run on.
    assert(row("manu").state == Doing.human && row("manu").model.isNull && row("manu").network.isNull);
    auto fresh = row("ada");
    assert(fresh.state == Doing.sleeping && !fresh.live && fresh.session.isNull && fresh.positions == [Seat("coder", "Coder", PositionKind.worker)]);
    assert(fresh.model.get == ModelInUse(S("opus-5"), S("claude"), "default") && fresh.account.get == "claude"
        && fresh.network.get == "Web tools off (role); shell network not enforced on Claude" && fresh.warmth.isNull);

    // A session: queued, then running on its ticket, then idle; after half an hour of nothing it sleeps.
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Port the edge", assignee: "ada"));
    company.db.run("INSERT INTO sessions (staff_id,position_id,status,ticket_id,model,account_id,runtime,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
        ada, company.org.position("coder").id, "queued", ticket, "opus-5", claude, "claude", now(), now());
    assert(row("ada").state == Doing.queued);
    company.db.run(`UPDATE sessions SET status='running', active_prompt='{"effort":{"value":"high","default_effort":"medium"}}'`);
    auto working = row("ada");
    assert(working.state == Doing.working && working.live && working.session.get == "S-1" && working.ticket.get == "T-1" && working.ticket_label.get == "Port the edge"
        && working.model.get == ModelInUse(S("opus-5"), S("claude"), "session") && working.effort.get == "high" && working.default_effort.get == "medium");
    company.db.run("UPDATE sessions SET status='idle', turns=1");
    assert(row("ada").state == Doing.stopped);
    company.db.run("UPDATE sessions SET updated_at=?", (Clock.currTime(UTC()) - 1.hours).timestamp);
    assert(row("ada").state == Doing.sleeping);
    company.db.run("UPDATE staff SET status='paused' WHERE id=?", ada);
    assert(row("ada").state == Doing.paused);
    company.db.run("UPDATE staff SET status='active' WHERE id=?", ada);

    // Waiting: on whoever must answer a request, then on anyone its last message asked.
    const conversation = company.conversations.start(OpenConversation(by: ada, title: "Edge", members: ["manu", "bob"]));
    company.conversations.post(conversation, ada, "@bob can you check the routes?");
    auto asked = row("ada");
    assert(asked.waiting.length == 1 && asked.waiting[0].who == "@bob" && asked.waiting[0].why == WaitReason.question && asked.waiting[0].ref_ == "C-1");
    company.conversations.post(conversation, bob, "Looks right.");
    assert(row("ada").waiting.length == 0);
    company.requests.askDecision(AskDecision(by: ada, to: "manu", working_on: "Porting the web edge to D for Manu", why_yours: "You own the release schedule",
        situation: "The read routes pass their tests against a copy of the company database.", question: "Should the edge ship before sessions are written?",
        options: ["Ship it now", "Wait for sessions"]));
    auto needs = row("ada");
    assert(needs.state == Doing.needsInput && needs.waiting[0].who == "@manu" && needs.waiting[0].why == WaitReason.decision && needs.waiting[0].ref_ == "D-1");

    // A fresh rest note shows until the session finishes another turn.
    company.db.run("INSERT INTO rest_notes (staff_id,session_id,ticket_id,category,reason,on_ref,turns,created_at) VALUES (?,1,?,'waiting-on-review','Asked manu','D-1',1,?)", ada, ticket, now());
    company.db.run("INSERT INTO rest_notes (staff_id,ticket_id,category,reason,turns,created_at) VALUES (?,?,'waiting-on-limit','',1,'2020-01-01T00:00:00.000Z')", ada, ticket);
    const stops = company.presence.stoppages();
    assert(stops.counts[0] == CategoryCount("waiting", 1, 1) && stops.counts[4] == CategoryCount("other", 0, 1) && stops.weekly.length == 2
        && stops.otherReasons == [ReasonCount("[waiting-on-limit: no reason recorded]", 0, 1)]);
    company.db.run("DELETE FROM rest_notes WHERE category='waiting-on-limit'");
    assert(row("ada").rest.get == Rest("waiting", "Asked manu", S("D-1"), S("T-1"), row("ada").rest.get.at));
    company.db.run("UPDATE sessions SET turns=3");
    assert(row("ada").rest.isNull);

    // Warmth: Claude counts down from its last call; Codex only guesses; a turn that made no call warms nothing.
    const at = Clock.currTime(UTC());
    company.db.run("INSERT INTO ledger (session_id,staff_id,runtime,tokens_in,cache_read,cache_write,cache_write_1h,context_tokens,last_call_at,at) VALUES (1,?,?,?,?,?,?,?,?,?)",
        ada, "claude", 100, 800, 100, 100, 5000, (at - 60.seconds).timestamp, (at - 50.seconds).timestamp);
    company.db.run("UPDATE sessions SET updated_at=?", now());
    auto warm = row("ada").warmth.get;
    assert(warm.state == WarmthState.warm && warm.ttl.get == "1h" && warm.ttl_basis.get == "observed" && warm.remaining_s.get > 3500 && warm.remaining_s.get <= 3540
        && warm.last_hit_ratio.get == 0.8 && warm.context_tokens.get == 5000 && warm.runtime == "claude");
    assert(company.presence.warmth(SessionId(1)).get.state == WarmthState.warm);
    Turn call = {runtime: S("claude"), at: (at - 2.hours).timestamp, tokens_in: Nullable!long(10)};
    auto cold = agentBackend("claude").cacheWarmth([call], AccountKind.apiKey, at);
    assert(cold.state == WarmthState.cold && cold.ttl.get == "5m" && cold.ttl_basis.get == "assumed" && cold.remaining_s.get == 0);
    call.at = (at - 60.seconds).timestamp;
    call.cache_read = 5;
    assert(agentBackend("codex").cacheWarmth([call], AccountKind.machine, at).state == WarmthState.likelyWarm);
    assert(agentBackend("gemini").cacheWarmth([call], AccountKind.machine, at).state == WarmthState.unknown);
    Turn failed = {at: now(), started_at: S(now())};
    assert(!failed.madeCall && call.madeCall);

    // Network, by backend.
    auto confined = Shell(Nullable!CodexSandbox.init, CodexSandbox.confined);
    assert(agentBackend("codex").network(Access(Nullable!bool(false), false, confined)) == NetworkAccess(Nullable!bool(false), false, Enforcement.sandbox, "Network off (role)"));
    assert(agentBackend("codex").network(Access(Nullable!bool(false), false, Shell(Nullable!CodexSandbox(CodexSandbox.full), CodexSandbox.confined))).label == "Network on: full access, role setting not enforced");
    assert(agentBackend("codex").network(Access(Nullable!bool(true), true, Shell(Nullable!CodexSandbox.init, CodexSandbox.confined, false))).label == "Network off (operator setting)");
    assert(agentBackend("codex").network(Access(Nullable!bool(false), true, confined)).label == "Network off (agent)");
    assert(agentBackend("gemini").network(Access(Nullable!bool.init, false, confined)).label == "Gemini Confined: native tool requests denied; agy may auto-approve web searches");

    // Retired: the last session and when it finished.
    company.db.run("UPDATE sessions SET status='done', ended_at='2026-12-01T00:00:00.000Z'");
    company.db.run("UPDATE staff SET status='retired' WHERE id=?", ada);
    auto gone = row("ada");
    assert(gone.state == Doing.retired && !gone.live && gone.finished_at.get == "2026-12-01T00:00:00.000Z" && gone.ticket.get == "T-1" && gone.model.get.source == "session");
    assert(restCategory("done-for-now") == "done" && restCategory("waiting-on-limit") == "other" && restCategory("blocked") == "blocked");

    // The graveyard lists it with what it worked on.
    assert(company.presence.graveyard().length == 1);
    company.db.run("UPDATE sessions SET summary=? WHERE staff_id=?", SWEEP_SUMMARY ~ " 3 silent turns", ada);
    const grave = company.presence.graveyard()[0];
    assert(grave.handle == "ada" && grave.ended_at.get == "2026-12-01T00:00:00.000Z" && grave.sessions >= 1 && grave.swept && grave.summary.get.length
        && grave.worked.length == 1 && grave.worked[0].ref_ == "T-1" && grave.reviewed.length == 0);
    company.db.run("UPDATE items SET reviewer_id=? WHERE owner_type='ticket' AND owner_id=1", ada);
    company.db.run("INSERT INTO items (owner_type, owner_id, kind, text, created_by, reviewer_id, created_at, updated_at) VALUES ('ticket',1,'check','Review',?,?,?,?)", manu, ada, now(), now());
    const reviewer = company.presence.graveyard()[0];
    assert(reviewer.worked.length == 0 && reviewer.reviewed.length == 1 && reviewer.reviewed[0].ref_ == "T-1");
}

unittest
{
    import core.time : days, hours, minutes;
    import std.algorithm : startsWith;

    import headcount.company : testCompany, testPosition;
    import headcount.company.org : Hire;
    import headcount.company.requests : AskDecision;
    import headcount.company.tickets : CreateTicket;
    import headcount.db : now;

    auto company = testCompany();
    scope (exit) company.db.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const ned = company.org.hire(Hire(handle: "ned", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Write the lexer", assignee: "ned"));
    company.db.run("UPDATE tickets SET status='in_progress' WHERE id=?", ticket);
    const start = Clock.currTime(UTC());
    const session = SessionId(company.db.insert("INSERT INTO sessions (staff_id,status,ticket_id,turns,created_at,updated_at) VALUES (?,'idle',?,1,?,?)", ned, ticket, now(),
        (start - 10.minutes).timestamp));
    company.db.run("UPDATE notices SET delivered_at=? WHERE staff_id=?", now(), ned);
    long events(string type) => company.db.get("SELECT COUNT(*) n FROM events WHERE type=?", type)["n"].get!long;

    // A worker idle on work in progress with nothing saying why is asked once, and woken by the asking.
    assert(company.presence.nudge(1.hours).length == 0);
    assert(company.presence.nudge() == ["[S-1] nudged for a rest note (T-1)"]);
    assert(company.db.get("SELECT n.body FROM notices n JOIN events e ON e.id=n.event_id WHERE e.type='staff.nudged' AND n.staff_id=? AND n.delivered_at IS NULL", ned)["body"].get!string
        .startsWith("You have been idle over 5 minutes with T-1 in progress and nothing saying why."));
    // While that waits to be delivered, and until a turn has answered it, nothing more is done.
    assert(company.presence.nudge().length == 0);
    company.db.run("UPDATE notices SET delivered_at=? WHERE staff_id=?", now(), ned);
    assert(company.presence.nudge().length == 0);
    // A turn later and still no reason: the ticket's owner is told, once.
    company.db.run("UPDATE sessions SET turns=2 WHERE id=?", session);
    assert(company.presence.nudge() == ["[S-1] silent after a nudge: owner told (T-1)"]);
    assert(company.db.get("SELECT n.body FROM notices n JOIN events e ON e.id=n.event_id WHERE e.type='staff.silent' AND n.staff_id=?", manu)["body"].get!string
        == `@ned is idle on T-1 "Write the lexer" and gave no reason after a nudge. Ask them in a conversation, or check the ticket and their session.`);
    assert(company.presence.nudge().length == 0 && events("staff.silent") == 1);
    // A fresh rest note says why, and one who waits on someone is left alone.
    company.db.run("INSERT INTO rest_notes (staff_id,session_id,ticket_id,category,reason,turns,created_at) VALUES (?,?,?,'other','Thinking',2,?)", ned, session, ticket, now());
    assert(company.presence.nudge().length == 0);
    company.db.run("UPDATE sessions SET turns=5 WHERE id=?", session);
    assert(company.presence.nudge() == ["[S-1] nudged for a rest note (T-1)"]);
    company.db.run("UPDATE notices SET delivered_at=? WHERE staff_id=?", now(), ned);

    // The idle sweep takes a temporary worker's session that has sat a day, unless its ticket waits on someone.
    assert(company.sessions.sweepable(24.hours).length == 0);
    company.db.run("UPDATE sessions SET updated_at=? WHERE id=?", (start - 25.hours).timestamp, session);
    assert(company.sessions.sweepable(24.hours).map!(s => s.id).array == [session]);
    company.db.run("UPDATE tickets SET status='review' WHERE id=?", ticket);
    assert(company.sessions.sweepable(24.hours).length == 0);
    company.db.run("UPDATE tickets SET status='in_progress' WHERE id=?", ticket);

    // Reminders: a ticket past its due date and one a day without activity, said again each day while it lasts.
    company.db.run("UPDATE tickets SET due_at=? WHERE id=?", (start + 1.hours).timestamp, ticket);
    assert(company.presence.remind(start + 30.minutes) == 0);
    assert(company.presence.remind(start + 25.hours) == 2 && events("clock.ticket_overdue") == 1 && events("clock.ticket_stalled") == 1);
    assert(company.db.get("SELECT summary FROM events WHERE type='clock.ticket_stalled'")["summary"].get!string
        == `T-1 "Write the lexer" has had no ticket activity for 24 hours. Check with its assignee and record the next step.`);
    // The same day is not said twice. (A reminder is stamped when it is written, which here is before the time the scan was given.)
    company.db.run("UPDATE events SET created_at=? WHERE type LIKE 'clock.%'", (start + 25.hours).timestamp);
    assert(company.presence.remind(start + 25.hours) == 0 && company.presence.remind(start + 26.hours) == 0);
    // A decision asked of someone is brought up again after four hours; its asker waits, so its ticket has not stalled.
    company.requests.askDecision(AskDecision(by: ned, to: "manu", working_on: "Writing the lexer for the new front end", why_yours: "You own the language design",
        situation: "The lexer handles every token but nested comments, which the grammar leaves open.", question: "Should comments nest?", options: ["Nest them", "Do not"]));
    assert(company.presence.remind(start + 49.hours + 30.minutes) == 2 && events("clock.ticket_overdue") == 2 && events("clock.ticket_stalled") == 1 && events("clock.decision_unanswered") == 1);
    assert(company.db.get("SELECT summary FROM events WHERE type='clock.decision_unanswered'")["summary"].get!string
        .startsWith("D-1 still needs your decision: Should comments nest?"));
}

/**
 * Turning notices into turns.
 *
 * A notice waits in the database until the host hands it to its reader. For an agent that means a prompt:
 * added to the turn in progress, or queued as the next one. Notices settle for a moment first, so that a
 * burst arrives as one prompt, and those that only inform wait to ride along with something that would
 * have woken the agent anyway. An agent with no session is started only by what is addressed to it.
 */
module headcount.host.delivery;

import core.time : Duration, minutes, seconds;
import std.algorithm : any, canFind, filter, map, sort;
import std.array : array, join;
import std.conv : to;
import std.datetime.systime : SysTime;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.agent : WakeCause;
import headcount.company : Company;
import headcount.company.events : BROADCAST_TYPE, PendingNotice;
import headcount.company.runtimes : RoleAccountUnavailable;
import headcount.company.sessions : providerStop, Queue, switchState;
import headcount.company.types;
import headcount.db : DB, found, now, timestamp;
import headcount.notices : awarenessNoticeSql, batchedNoticeSql, QUIET_TYPES;

/// A worker woken after days without a session is given what is addressed to it and this many of the newest others.
enum REVIVAL_TAIL = 20;

private immutable TICKET_STARTS = ["ticket.unblocked", "ticket.assigned", "ticket.created"];

private string noticeText(const PendingNotice[] notices, bool midTurn)
{
    string lines;
    foreach (i, n; notices) lines ~= (i ? "\n" : "") ~ (i + 1).to!string ~ ". " ~ (n.urgent ? "(sent at once) " : "") ~ n.body;
    return "[Harness notices" ~ (midTurn ? " arriving while you work" : "") ~ ": " ~ notices.length.to!string ~ " new]\n" ~ lines ~ "\n\n"
        ~ "These are automated notices from the harness, not a person speaking in this session. "
        ~ (midTurn ? "Take them into account now: if they change what you are doing, adjust; if they need an action, do it through the harness tools; then carry on with your work."
            : "Take these notices into account and act through the harness tools where needed. Then continue your authorized assigned work if it is runnable, staying within its scope. "
            ~ "Respect human steering and explicit stop, pause, handover, session-end, approval, decision and waiting instructions. End your turn when your work is done or cancelled, "
            ~ "or when you are genuinely waiting or blocked with no runnable assigned work; record rest_note as required. "
            ~ "Awareness-only notices need no acknowledgement or reply; correct any maintained article they make wrong.");
}

/**
 * What a batch of notices becomes in a session. What a person typed into this session goes in as they wrote
 * it, everything else in the notice wrapper. Text typed into another session, since ended, is left out: it
 * stays on record as its event.
 */
string deliveryText(const PendingNotice[] notices, bool midTurn, Nullable!SessionId session)
{
    string[] parts;
    foreach (n; notices)
        if (n.type == "session.input" && !session.isNull && n.entity_id == session.get.value) parts ~= n.body;
    const rest = notices.filter!(n => n.type != "session.input").array;
    if (rest.length) parts ~= noticeText(rest, midTurn);
    return parts.join("\n\n");
}

/// The notices of a batch whose text `deliveryText` gives a session: what was typed into another is left out.
NoticeId[] carriedOf(const PendingNotice[] notices, Nullable!SessionId session)
{
    return notices.filter!(n => n.type != "session.input" || (!session.isNull && n.entity_id == session.get.value)).map!(n => NoticeId(n.id.value)).array;
}

/// The chats a batch of notices came from: the turn that handles them is charged to them.
ConversationId[] chatsOf(const PendingNotice[] notices)
{
    ConversationId[] chats;
    foreach (n; notices)
        if (n.entity_type == Entity.conversation && !chats.canFind(ConversationId(n.entity_id))) chats ~= ConversationId(n.entity_id);
    return chats;
}

/// Why a batch of notices wakes a session.
WakeCause[] noticeWake(const PendingNotice[] notices, Nullable!SessionId session, scope bool delegate(const PendingNotice) addressed)
{
    WakeCause[] causes;
    void add(WakeCause c)
    {
        if (!causes.canFind(c)) causes ~= c;
    }

    foreach (n; notices)
    {
        if (n.type == "session.input")
        {
            if (!session.isNull && n.entity_id == session.get.value) add(WakeCause.typed);
        }
        else if (n.type == "staff.nudged") add(WakeCause.nudge);
        else add(addressed(n) ? WakeCause.addressed : WakeCause.notice);
    }
    return causes.length ? causes : [WakeCause.notice];
}

/// How notices are timed.
struct Timing
{
    Duration settle = 2.seconds; /// a notice waits this long for others to join it
    Duration batch = 5.minutes; /// the longest a notice that may be batched waits, from the oldest
}

final class Delivery
{
    private Company company;
    private DB db;
    private void delegate(string) log;

    /**
     * Hands text to a session's turn in progress, with how it would read as a prompt of its own and the chats it
     * came from; false when the turn ended first. Null until turns are run by this host, and a running session's
     * notices then wait for its turn to end.
     */
    bool delegate(SessionId session, string text, string asPrompt, ConversationId[] chats, const NoticeId[] carried) steer;

    // For each agent with no session, the newest waiting notice already found not to start it. Its backlog stays waiting and is not looked at again until a newer one arrives.
    private long[StaffId] parked;
    private string[StaffId] startFailures;

    this(Company company, void delegate(string) log)
    {
        this.company = company;
        db = company.db;
        this.log = log;
    }

    /**
     * Whether a notice is aimed at this agent: a post in a chat of two it is in, a mention by a human or a
     * manager, a request it is to answer or the answer to one it asked, a ticket it can now take up, or an open
     * ticket on which its step is next.
     * A plain agent's mention is not: it must not start a paid session.
     */
    bool addressed(StaffId staff, const PendingNotice n)
    {
        import std.regex : matchFirst, regex;
        import std.string : indexOf;

        if (TICKET_STARTS.canFind(n.type) && n.entity_type == Entity.ticket)
        {
            const t = company.tickets.get(TicketId(n.entity_id));
            return t.assignee_id.get(StaffId.init) == staff && t.status != TicketStatus.done && t.status != TicketStatus.cancelled && !company.tickets.blockers(t).length;
        }
        if (n.next_up && n.entity_type == Entity.ticket)
        {
            const status = company.tickets.get(TicketId(n.entity_id)).status;
            return status != TicketStatus.done && status != TicketStatus.cancelled;
        }
        // Subscribers to the actor or the kind of event get these notices too: only the one asked, or the asker, is addressed.
        if (["decision.requested", "decision.answered", "assistance.requested", "assistance.answered"].canFind(n.type))
        {
            if (n.entity_type != Entity.request) return false;
            auto r = db.get("SELECT asker_id, to_id FROM requests WHERE id=?", n.entity_id);
            return r.found && r[n.type[$ - 9 .. $] == "requested" ? "to_id" : "asker_id"].to!long == staff.value;
        }
        if (!["message.posted", "message.mentioned", "conversation.opened"].canFind(n.type) || n.entity_type != Entity.conversation) return false;
        const members = db.all("SELECT staff_id FROM conversation_members WHERE conversation_id=?", n.entity_id).map!(m => m["staff_id"].to!long).array;
        const peer = company.peerChats.link(ConversationId(n.entity_id));
        if (!peer.isNull && peer.get.local_staff == staff) return true; // a message from another company is always for its one member here
        if (n.type != "message.mentioned" && members.length == 2 && members.canFind(staff.value)) return true;
        if (n.actor_id.isNull || !company.org.canManage(company.org.staff(n.actor_id.get))) return false;
        if (n.type == "message.mentioned") return true;
        if (n.type != "message.posted") return false;
        // A post's notice reads `@author in C-n "title": text`: the mention is looked for in the text alone.
        const cut = n.body.indexOf(`": `);
        const text = cut < 0 ? n.body[$ .. $] : n.body[cut + 3 .. $];
        return !text.matchFirst(regex("@" ~ company.org.staff(staff).handle ~ "(?![a-z0-9_-])")).empty;
    }

    // Whether a person has written to this agent since its provider's safeguards stopped it: that lets it go on. What agents send it waits.
    private bool written(StaffId staff, const Session stopped)
    {
        const after = switchState(stopped)["provider_stop"]["after"].to!long;
        return company.events.peekNotices(staff).any!(n => n.id.value > after && !n.actor_id.isNull && company.org.staff(n.actor_id.get).kind == StaffKind.human
            && (n.type == "session.input" || (["message.posted", "message.mentioned", "conversation.opened"].canFind(n.type) && addressed(staff, n))));
    }

    /// A line naming the group chats with messages this person was not woken for. It rides on a wake that is happening anyway.
    string unreadLine(StaffId staff)
    {
        string[] groups;
        foreach (r; db.all(`SELECT c.id, c.title, (SELECT COUNT(*) FROM messages x WHERE x.conversation_id=c.id AND x.id>m.last_read_id AND x.author_id<>?) AS unread
                FROM conversations c JOIN conversation_members m ON m.conversation_id=c.id AND m.staff_id=?
                WHERE (SELECT COUNT(*) FROM conversation_members y WHERE y.conversation_id=c.id) > 2 AND c.status<>'concluded'`, staff, staff))
            if (r["unread"].to!long > 0) groups ~= "C-" ~ r["id"].to!long.to!string ~ ` "` ~ r["title"].get!string ~ `" (` ~ r["unread"].to!long.to!string ~ ")";
        return groups.length ? "\n\n[Unread in group chats, not addressed to you: " ~ groups.join(", ")
            ~ ". Read them only if they bear on your work: conv_read with a limit of the unread count.]" : "";
    }

    private void acknowledge(const NoticeId[] ids)
    {
        foreach (id; ids) db.run("UPDATE notices SET delivered_at=?, read_at=?, claimed_session=NULL WHERE id=?", now(), now(), id);
    }

    // An agent the host cannot start is never silent: said once for each reason, and put on the agent's row for people to see.
    package void reportStartFailure(StaffId staff, string reason)
    {
        if (startFailures.get(staff, null) != reason)
        {
            startFailures[staff] = reason;
            log("[host] cannot start @" ~ company.org.staff(staff).handle ~ ": " ~ reason);
        }
        try db.run("UPDATE staff SET start_error=?, start_error_at=? WHERE id=? AND start_error IS NOT ?", reason, now(), staff, reason);
        catch (Exception e) log("[host] could not record why @" ~ company.org.staff(staff).handle ~ " cannot start: " ~ e.msg);
    }

    /// Hand waiting notices to agents. Nothing is delivered while all agents are paused.
    void pass(SysTime at, Timing timing = Timing.init)
    {
        if (!company.sessions.hold().isNull) return;
        const cutoff = timestamp(at - timing.settle), batchCutoff = timestamp(at - timing.batch);
        const awareness = awarenessNoticeSql(QUIET_TYPES), batched = batchedNoticeSql();
        // The deadline comes from the notices themselves, so that neither later arrivals nor a restart can put a batched wake off.
        auto pending = db.all(`SELECT n.staff_id, MAX(n.id) AS last, MAX(n.urgent) AS urgent,
                MAX(CASE WHEN NOT ` ~ awareness ~ ` AND NOT ` ~ batched ~ ` THEN n.created_at END) AS newest,
                MIN(CASE WHEN ` ~ batched ~ ` THEN n.created_at END) AS oldest_batch
            -- CROSS JOIN keeps this order: from the few agents to what waits for each, not over every notice there is.
            FROM staff s CROSS JOIN notices n ON n.staff_id=s.id CROSS JOIN events e ON e.id=n.event_id
            WHERE n.delivered_at IS NULL AND n.claimed_session IS NULL AND e.type<>? AND s.kind='agent' AND s.status='active' GROUP BY n.staff_id`, BROADCAST_TYPE);
        foreach (p; pending)
        {
            const staff = StaffId(p["staff_id"].to!long), urgent = p["urgent"].to!long != 0, last = p["last"].to!long;
            const due = p["oldest_batch"].type == Json.Type.string && p["oldest_batch"].get!string <= batchCutoff;
            if (!urgent && !due && (p["newest"].type != Json.Type.string || p["newest"].get!string > cutoff)) continue;
            auto live = company.sessions.active(staff);
            if (!live.isNull && !providerStop(live.get).isNull)
            {
                // Its notices join the turn when it is claimed.
                if (written(staff, live.get)) company.control.letGoOn(live.get.id);
                continue;
            }
            // What may be batched or only informs joins a queued turn when it is claimed.
            if (!live.isNull && live.get.status == SessionStatus.queued) continue;
            if (!live.isNull && live.get.status == SessionStatus.running)
            {
                steerInto(staff, live.get);
                continue;
            }
            // Only what is addressed to it starts an agent that has no session and no standing role. The rest stays
            // waiting, unacknowledged, and goes out with its next start.
            const reviving = live.isNull && !company.org.seatsOf(staff).any!(x => x.kind == PositionKind.standing);
            if (reviving)
            {
                if (parked.get(staff, 0) == last) continue;
                if (!company.events.peekNotices(staff).any!(n => addressed(staff, n)))
                {
                    parked[staff] = last;
                    continue;
                }
                parked.remove(staff);
            }
            try
            {
                // The acknowledgement and the prompt it becomes are one transaction: neither outlives the other.
                db.tx({
                    if (!company.sessions.hold().isNull) return; // paused since the pass began: nothing is taken
                    auto notices = company.events.takeNotices(staff);
                    string more;
                    if (reviving)
                    {
                        auto others = notices.filter!(n => !addressed(staff, n)).map!(n => n.id.value).array;
                        others.sort();
                        const older = others[0 .. others.length > REVIVAL_TAIL ? $ - REVIVAL_TAIL : 0];
                        if (older.length)
                        {
                            notices = notices.filter!(n => !older.canFind(n.id.value)).array;
                            foreach (id; older) db.run("UPDATE notices SET read_at=NULL WHERE id=?", id);
                            more = "\n\n[" ~ older.length.to!string ~ " older notice" ~ (older.length == 1 ? "" : "s")
                                ~ " from while you had no session are unread in your inbox; read them with inbox only if they bear on your work.]";
                        }
                    }
                    const session = live.isNull ? Nullable!SessionId.init : Nullable!SessionId(live.get.id);
                    const text = deliveryText(notices, false, session);
                    if (!text.length) return;
                    Queue opts = {conversations: chatsOf(notices), wake: noticeWake(notices, session, n => addressed(staff, n))};
                    // A new session works on the ticket of its own that started it.
                    if (live.isNull)
                        foreach (n; notices)
                            if (n.entity_type == Entity.ticket && addressed(staff, n) && company.tickets.get(TicketId(n.entity_id)).assignee_id == Nullable!StaffId(staff))
                                opts.ticket = TicketId(n.entity_id);
                    const queued = company.sessions.queue(staff, text ~ more ~ unreadLine(staff), opts);
                    company.events.carry(carriedOf(notices, session), queued);
                });
                startFailures.remove(staff);
            }
            catch (RoleAccountUnavailable e)
            {
                // The transaction took the delivery back with it; the notices wait for the next try.
                reportStartFailure(staff, e.msg);
            }
        }
        broadcasts();
    }

    // Notices for a session in the middle of a turn go into that turn when the host can reach it. They cancel nothing the
    // agent has under way, however urgent, and nor does what a person types: Claude words a call cancelled for a message
    // as a person's refusal, tells the agent to wait for that person, and the agent does.
    private void steerInto(StaffId staff, const Session live)
    {
        // Fresh messages should wake the idle session once a stop that was asked for has happened.
        if (steer is null || !live.interrupt_by.isNull) return;
        const session = Nullable!SessionId(live.id);
        PendingNotice[] notices;
        const taken = db.tx({
            if (!company.sessions.hold().isNull) return false;
            notices = company.events.takeNotices(staff, session);
            return true;
        });
        if (!taken) return;
        const ids = notices.map!(n => n.id).array;
        const text = deliveryText(notices, true, session);
        if (!text.length)
        {
            acknowledge(ids);
            return;
        }
        const asPrompt = deliveryText(notices, false, session);
        // Claimed is not received. The notices wait until the backend takes the message in, and stay this session's
        // until its turn is settled; a message the turn never took comes back from it as a prompt.
        const carried = carriedOf(notices, session);
        if (steer(live.id, text, asPrompt, chatsOf(notices), carried)) return;
        // The turn ended first: the same notices become its next prompt.
        db.tx({
            const next = company.sessions.queue(staff, asPrompt, Queue(conversations: chatsOf(notices), wake: noticeWake(notices, session, n => addressed(staff, n))));
            company.events.carry(carried, next);
            acknowledge(ids);
        });
    }

    // An announcement wakes an idle agent it concerns; for everyone else it is in the inbox and wakes nothing later.
    private void broadcasts()
    {
        foreach (row; db.all("SELECT DISTINCT staff_id FROM notices WHERE broadcast_pending=1"))
        {
            const staff = StaffId(row["staff_id"].to!long);
            db.tx({
                if (!company.sessions.hold().isNull) return;
                const recipient = company.org.staff(staff);
                Nullable!Session live;
                if (recipient.kind == StaffKind.agent && recipient.status == StaffStatus.active) live = company.sessions.active(staff);
                if (!live.isNull && live.get.status == SessionStatus.idle && !live.get.end_requested && providerStop(live.get).isNull)
                {
                    auto notices = db.all(`SELECT n.id, n.body FROM notices n JOIN events e ON e.id=n.event_id
                        WHERE n.staff_id=? AND n.broadcast_pending=1 AND (json_extract(e.payload, '$.delivery')='wake_all_idle' OR ?=1 OR EXISTS (
                            SELECT 1 FROM tickets t WHERE t.id=? AND t.status NOT IN ('done','cancelled') AND (t.assignee_id=? OR t.owner_id=?)
                                AND t.id IN (SELECT value FROM json_each(e.payload, '$.related_tickets'))))
                        ORDER BY n.id`, staff, recipient.broadcast_wake, live.get.ticket_id, staff, staff);
                    if (notices.length)
                    {
                        const text = "[Announcements. Do not acknowledge or reply. Carry out requested actions within your authorized scope.]\n"
                            ~ notices.map!(n => "- " ~ n["body"].get!string).join("\n");
                        company.sessions.queue(staff, text ~ unreadLine(staff), Queue(wake: [WakeCause.announcement]));
                        acknowledge(notices.map!(n => NoticeId(n["id"].to!long)).array);
                    }
                }
                db.run("UPDATE notices SET broadcast_pending=0 WHERE staff_id=? AND broadcast_pending=1", staff);
            });
        }
    }
}

unittest
{
    import core.time : hours, minutes;
    import std.datetime.systime : Clock;
    import std.datetime.timezone : UTC;

    import headcount.company : testCompany, testPosition;
    import headcount.company.events : Emit, Manner = Delivery;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;

    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir;
    import std.path : buildPath;

    import headcount.agent : AccountKind, Model, UsageReading, UsageWindow, WEEK_MS;
    import headcount.company.accounts : AccountSpec;

    auto company = testCompany();
    scope (exit) company.close();
    // An account that reports a model, so that a session can be given something to run on.
    company.accounts.hostAccount = "";
    const root = buildPath(tempDir, "headcount-delivery-test");
    mkdirRecurse(buildPath(root, "profile"));
    scope (exit) rmdirRecurse(root);
    AccountSpec spec = {name: "main", provider: "claude", kind: AccountKind.profile, value: buildPath(root, "profile")};
    UsageReading seen;
    seen.ok = true;
    seen.checked_at = Clock.currTime(UTC()).timestamp;
    seen.models = [Model("claude-opus-5-5")];
    seen.windows = [UsageWindow(Nullable!string("claude:seven_day"), Nullable!long(WEEK_MS), "Weekly", Nullable!double(20), Nullable!string((Clock.currTime(UTC()) + 9.hours).timestamp))];
    company.accounts.setUsage(company.accounts.define(spec).id, seen);
    testPosition(company, "lead", "Lead", PositionId.init, "standing");
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "lead", manager: "manu")).id;
    const bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent, position: "coder", manager: "manu")).id;

    string[] said;
    auto delivery = new Delivery(company, (line) { said ~= line; });
    const later = Clock.currTime(UTC()) + 1.hours;

    // The text of a batch: typed words as written, the rest numbered in the wrapper.
    const typed = PendingNotice(NoticeId(1), false, "Look at this.", "", "session.input", Entity.session, 5);
    const told = PendingNotice(NoticeId(2), true, "T-1 changed.", "", "ticket.updated", Entity.ticket, 1);
    const five = Nullable!SessionId(SessionId(5));
    const text = deliveryText([typed, told], false, five);
    assert(text.canFind("Look at this.\n\n[Harness notices: 1 new]\n1. (sent at once) T-1 changed.\n\nThese are automated notices") && deliveryText([typed], false, Nullable!SessionId.init) == "");
    assert(deliveryText([told], true, five).canFind("[Harness notices arriving while you work: 1 new]"));
    assert(noticeWake([typed, told], five, n => false) == [WakeCause.typed, WakeCause.notice] && noticeWake(null, five, n => true) == [WakeCause.notice]);

    // A notice to an agent in a standing role queues a session for it once it has settled.
    company.events.emit(Emit(type: "ticket.updated", entity: company.refer(Entity.ticket, 1), actor: manu, summary: "T-1 moved on.", notify: [ada, bob]));
    delivery.pass(Clock.currTime(UTC()) - 1.hours);
    assert(company.sessions.active(ada).isNull);
    delivery.pass(later);
    auto woken = company.sessions.active(ada).get;
    assert(woken.status == SessionStatus.queued && woken.prompt.get.canFind("1. T-1 moved on.") && woken.prompt_wake == `["start","notice"]`);
    assert(!company.db.get("SELECT 1 FROM notices WHERE staff_id=? AND delivered_at IS NULL", ada).found);
    // A pool worker with no session is not started by traffic that is not addressed to it; the notice waits.
    assert(company.sessions.active(bob).isNull && company.db.get("SELECT 1 FROM notices WHERE staff_id=? AND delivered_at IS NULL", bob).found);
    // A mention by a manager is addressed to it, and brings the waiting notice along.
    company.events.emit(Emit(type: "message.mentioned", entity: company.refer(Entity.conversation, 9), actor: manu, summary: "@manu mentioned you.", notify: [bob]));
    delivery.pass(later + 1.hours);
    auto started = company.sessions.active(bob).get;
    assert(started.prompt.get.canFind("[Harness notices: 2 new]") && started.prompt_wake == `["start","addressed","notice"]` && started.prompt_convs == "[9]");

    // One that its provider's safeguards stopped is not woken by an agent's message, nor by what a person wrote before the stop; what one writes after it lets it go on.
    import headcount.agent : SafetyStop;

    company.db.run("UPDATE sessions SET status='idle', prompt=NULL, prompt_wake='[]' WHERE staff_id=?", ada);
    Emit word = {type: "message.mentioned", entity: company.refer(Entity.conversation, 9), actor: manu, summary: "@manu mentioned you.", notify: [ada]};
    company.events.emit(word);
    company.control.stoppedByProvider(woken.id, SafetyStop("cyber", "Flagged."));
    word.actor = bob;
    word.summary = "@bob mentioned you.";
    company.events.emit(word);
    delivery.pass(later + 1.hours);
    assert(company.sessions.active(ada).get.status == SessionStatus.idle && company.db.get("SELECT 1 FROM notices WHERE staff_id=? AND delivered_at IS NULL", ada).found);
    word.actor = manu;
    word.summary = "Go on.";
    company.events.emit(word);
    delivery.pass(later + 1.hours);
    woken = company.sessions.active(ada).get;
    assert(woken.status == SessionStatus.queued && providerStop(woken).isNull && woken.prompt.get.canFind("Anthropic's safeguards"));
    company.db.run("UPDATE notices SET delivered_at=created_at WHERE staff_id=?", ada);

    // Nothing is delivered while all agents are paused.
    company.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE staff_id=?", ada);
    company.sessions.holdAll(manu, true);
    company.events.emit(Emit(type: "ticket.updated", entity: company.refer(Entity.ticket, 1), actor: manu, summary: "Again.", notify: [ada]));
    delivery.pass(later + 2.hours);
    assert(company.sessions.active(ada).get.status == SessionStatus.idle);
    company.sessions.holdAll(manu, false);
    // A running session's notices go into its turn when the host can reach it, and become its next prompt when the turn has ended.
    company.db.run("UPDATE sessions SET status='running' WHERE staff_id=?", ada);
    delivery.pass(later + 2.hours);
    assert(company.db.get("SELECT 1 FROM notices WHERE staff_id=? AND delivered_at IS NULL", ada).found);
    string steered;
    bool takes = true;
    NoticeId[] given;
    delivery.steer = (SessionId s, string t, string asPrompt, ConversationId[] chats, const NoticeId[] carried) { steered = t; given = carried.dup; return takes; };
    delivery.pass(later + 2.hours);
    // Put into the turn, they stay the session's own and undelivered until the turn is settled.
    const running = company.sessions.active(ada).get.id;
    assert(steered.canFind("arriving while you work") && steered.canFind("1. Again.") && given.length == 1);
    assert(company.db.get("SELECT count(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL AND claimed_session=? AND carried_session IS NULL", ada, running)["n"] == 1);
    // A turn that had ended leaves them in the next prompt, which carries them until a backend takes it.
    company.db.run("UPDATE notices SET claimed_session=NULL WHERE staff_id=?", ada);
    takes = false;
    delivery.pass(later + 2.hours);
    assert(company.sessions.active(ada).get.prompt.get("").canFind("1. Again.") && company.events.carriedBy(running).canFind(given[0]));
    assert(!company.db.get("SELECT 1 FROM notices WHERE staff_id=? AND delivered_at IS NULL", ada).found);

    // Whose step is next hears of it at the next pass, idle or working, and once; whoever else hears of it is woken when the batch is due.
    testPosition(company, "desk", "Desk", PositionId.init, "standing");
    const cy = company.org.hire(Hire(handle: "cy", kind: StaffKind.agent, position: "desk", manager: "manu")).id;
    company.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE staff_id=?", ada);
    const paint = company.tickets.create(CreateTicket(by: manu, title: "Paint the store", assignee: "bob"));
    company.db.run("UPDATE notices SET delivered_at=created_at");
    const start = Clock.currTime(UTC());
    Emit step = {type: "ticket.signed_off", entity: company.refer(paint), actor: manu, summary: "Signed off.", notify: [cy], nextUp: [ada], delivery: Manner.batched};
    company.events.emit(step);
    delivery.pass(start);
    assert(company.sessions.active(ada).get.prompt.get("").canFind("[Harness notices: 1 new]\n1. (sent at once) Signed off.") && company.sessions.active(cy).isNull);
    company.db.run("UPDATE sessions SET status='running', prompt=NULL WHERE staff_id=?", ada);
    takes = true;
    steered = null;
    delivery.pass(start);
    assert(steered is null);
    step.summary = "Signed off too.";
    company.events.emit(step);
    delivery.pass(start);
    assert(steered.canFind("arriving while you work: 1 new]\n1. (sent at once) Signed off too.") && company.sessions.active(cy).isNull);
    steered = null;
    delivery.pass(start + 6.minutes);
    assert(steered is null && company.sessions.active(cy).get.prompt.get.canFind("[Harness notices: 2 new]\n1. Signed off.\n2. Signed off too."));

    // It starts whoever has neither a session nor a standing role, on the ticket if that is theirs. Anyone else who hears of it is not started, however long it waits.
    const dan = company.org.hire(Hire(handle: "dan", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const eve = company.org.hire(Hire(handle: "eve", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    company.db.run("UPDATE sessions SET status='done', prompt=NULL");
    company.db.run("INSERT INTO subscriptions (staff_id,target_type,target,created_at) VALUES (?,'event_type','ticket.signed_off',?)", eve, now());
    Emit verdict = {type: "review.completed", entity: company.refer(paint), actor: manu, summary: "PASS.", notify: [bob, eve], nextUp: [bob], explicitOnly: true, delivery: Manner.batched};
    company.events.emit(verdict);
    step.notify = null;
    step.nextUp = [dan];
    company.events.emit(step);
    const resumed = Clock.currTime(UTC());
    delivery.pass(resumed);
    const reads = company.sessions.active(bob).get, lands = company.sessions.active(dan).get;
    assert(reads.prompt.get.canFind("1. (sent at once) PASS.") && reads.ticket_id == Nullable!TicketId(paint) && reads.prompt_wake == `["start","addressed"]`);
    assert(lands.prompt.get.canFind("[Harness notices: 1 new]\n1. (sent at once) Signed off too.") && lands.ticket_id.isNull);
    delivery.pass(resumed + 1.hours);
    assert(company.sessions.active(eve).isNull && company.db.get("SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL", eve)["n"] == 2);
    // Nor is anyone once the ticket is closed.
    company.db.run("UPDATE sessions SET status='done', prompt=NULL");
    company.db.run("UPDATE tickets SET status='done' WHERE id=?", paint);
    company.events.emit(step);
    delivery.pass(resumed + 1.hours);
    assert(company.sessions.active(dan).isNull);
}

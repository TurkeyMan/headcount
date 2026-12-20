/// Events: the record of what happened, the notices each one sends, broadcasts, and the watches people keep.
module headcount.company.events;

import std.algorithm : canFind, filter, map, min;
import std.array : array, join, replace, split;
import std.conv : to;
import std.regex : ctRegex, matchFirst;
import std.string : strip, toLower;
import std.typecons : Nullable;

import vibe.data.json : Json, serializeToJson;
import vibe.data.serialization : embedNullable;

import headcount.db : DB, found, isSafeInteger, now, P;
import headcount.company : Company;
import headcount.company.types;
import headcount.notices : awarenessNoticeSql, batchedNoticeSql, QUIET_TYPES;

/// When a notice may wait rather than wake its recipient.
enum Delivery : string
{
    asUsual = "",
    batched = "batched", /// wakes within a bounded time, together with others
    fyi = "fyi", /// rides along with the next wake; never a reason for one
}

/// An event to record and who should hear of it.
struct Emit
{
    string type;
    Ref entity;
    StaffId actor; /// acting staff ID, zero for none; never notified of their own event
    string summary;
    StaffId[] notify; /// explicit recipients; zeroes are skipped
    bool urgent;
    string[] tags;
    Nullable!ProjectId project_id;
    Json payload = Json.emptyObject;
    bool explicitOnly; /// skip subscribers
    bool lazyForManagers; /// managers hear of it with their next wake rather than being woken
    string noticeBody; /// notice text when it differs from the summary
    Nullable!StaffId excludeNoticeFor;
    string[StaffId] noticeBodyFor; /// per-recipient notice text
    Delivery delivery;
    StaffId[] fyiNotify; /// recipients who only need awareness
    bool statusTransition; /// also reaches watchers of "ticket.status"
}

/// What a watch follows.
enum Watch : string
{
    ticket = "ticket",
    conversation = "conversation",
    article = "kb_article",
    project = "project",
    staff = "staff",
    tag = "tag",
    eventType = "event_type", /// an exact event type, a family such as "ticket.*", or "*"
    forgeRepo = "forge_repo",
}

/// One of a person's watches, with its target as a reference.
struct Subscription
{
    SubscriptionId id;
    Watch target_type;
    string target;
    @embedNullable Nullable!string project; /// event-type watches only: limited to this project
    bool unassigned_only;
}

/// A notice in someone's inbox.
struct Notice
{
    NoticeId id;
    bool urgent;
    string body, created_at;
    bool read;
    string type;
    Ref origin; /// the conversation a collaboration request came from; zero for none

    /// On the wire the origin, when there is one, is its kind's text and its row.
    Json toJson() const
    {
        auto notice = Json(["id": id.toJson, "urgent": Json(urgent), "body": Json(body), "created_at": Json(created_at), "read": Json(read), "type": Json(type)]);
        if (origin) notice["origin"] = Json(["type": Json(cast(string) origin.kind), "id": Json(origin.row)]);
        return notice;
    }
}

/// Which notices `inbox` lists.
struct InboxOptions
{
    bool include_read, broadcasts_only, collaborations_only;
    long limit = 50;
}

/// An undelivered notice as the host sees it.
struct PendingNotice
{
    NoticeId id;
    bool urgent;
    string body, created_at, type;
    Entity entity_type; /// what the event is about, as the event stores it: a kind and a row
    long entity_id;
    Nullable!StaffId actor_id;
}

/// One line of the event record.
struct EventLine
{
    EventId id;
    string type, summary, created_at;
}

/// How a broadcast reaches agents that are idle.
enum BroadcastDelivery : string
{
    nextTurn = "next_turn",
    wakeRelatedIdle = "wake_related_idle",
    wakeAllIdle = "wake_all_idle",
}

/// A broadcast notice to send.
struct Broadcast
{
    StaffId by;
    string message;
    string[] recipients; /// @handle, #T-123 or @[role-slug]
    Nullable!TicketId ticket;
    BroadcastDelivery delivery;
}

enum BROADCAST_TYPE = "notice.broadcast";

final class Events
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// Record an event and send a notice of it to its explicit recipients and to everyone whose watch matches. Returns the event's ID.
    EventId emit(Emit e)
    {
        // Insertion order decides notice order: explicit recipients first.
        StaffId[] recipients;
        void add(StaffId id)
        {
            if (id && !recipients.canFind(id)) recipients ~= id;
        }

        foreach (id; e.notify) add(id);
        if (!e.explicitOnly)
        {
            static struct Target
            {
                Watch type;
                string key;
            }

            auto targets = [Target(Watch.eventType, e.type), Target(Watch.eventType, e.type.split(".")[0] ~ ".*"), Target(Watch.eventType, "*")];
            foreach (watch; [Watch.ticket, Watch.conversation, Watch.article, Watch.project, Watch.staff])
                if (cast(string) watch == cast(string) e.entity.kind) targets = Target(watch, e.entity.row.to!string) ~ targets;
            if (e.statusTransition) targets ~= Target(Watch.eventType, "ticket.status");
            if (e.actor) targets ~= Target(Watch.staff, e.actor.to!string);
            if (e.project_id.get(ProjectId.init)) targets ~= Target(Watch.project, e.project_id.get.to!string);
            foreach (t; e.tags) targets ~= Target(Watch.tag, normTag(t));

            // A watch limited to a project matches by the event's project, which for a ticket event is the ticket's.
            Nullable!ProjectId project = e.project_id;
            if (project.isNull && e.entity.isA(Entity.ticket))
            {
                auto row = db.get("SELECT project_id FROM tickets WHERE id=?", e.entity.row);
                if (row.found && row["project_id"].type == Json.Type.int_) project = ProjectId(row["project_id"].get!long);
            }
            const createdUnassigned = e.type == "ticket.created" && e.payload.type == Json.Type.object && e.payload["assignee_id"].type == Json.Type.null_;
            foreach (target; targets)
                foreach (row; db.all(`SELECT staff_id FROM subscriptions WHERE target_type=? AND target=?
                    AND (project_id IS NULL OR project_id=?) AND (unassigned_only=0 OR ?=1)`, target.type, target.key, project, createdUnassigned))
                    add(StaffId(row["staff_id"].get!long));
        }
        auto awarenessOnly = e.fyiNotify.filter!(id => !recipients.canFind(id)).array;
        foreach (id; awarenessOnly) add(id);
        recipients = recipients.filter!(id => id != e.actor && id != e.excludeNoticeFor.get(StaffId.init)).array;

        // Managers need the record of routine delegated activity, but not an extra turn for it.
        auto lazyFor = awarenessOnly;
        if (e.lazyForManagers)
        {
            const above = e.actor ? company.org.managersOf(company.org.staff(e.actor)).map!(s => s.id).array : null;
            foreach (id; recipients)
                if (!lazyFor.canFind(id) && (above.canFind(id) || company.org.canManage(company.org.staff(id)))) lazyFor ~= id;
        }

        auto payload = e.payload.type == Json.Type.object ? e.payload.clone : Json.emptyObject;
        payload["tags"] = serializeToJson(e.tags);
        if (e.delivery != Delivery.asUsual) payload["delivery"] = cast(string) e.delivery;
        if (lazyFor.length) payload["lazyFor"] = serializeToJson(lazyFor);
        const eventId = EventId(db.insert("INSERT INTO events (type,entity_type,entity_id,actor_id,summary,payload,created_at) VALUES (?,?,?,?,?,?,?)",
            e.type, e.entity.kind, e.entity.row, e.actor ? Nullable!StaffId(e.actor) : Nullable!StaffId.init, e.summary, payload.toString(), now()));

        const wakes = e.type == BROADCAST_TYPE && e.payload.type == Json.Type.object
            && e.payload["delivery"].type == Json.Type.string && e.payload["delivery"] != cast(string) BroadcastDelivery.nextTurn;
        foreach (id; recipients)
        {
            // A paused agent's notices wait for them; a retired one gets none.
            auto row = db.get("SELECT status FROM staff WHERE id=?", id);
            if (row.found && row["status"] == "retired") continue;
            const body = id in e.noticeBodyFor ? e.noticeBodyFor[id] : e.noticeBody.length ? e.noticeBody : e.summary;
            db.run("INSERT INTO notices (staff_id,event_id,urgent,body,created_at,broadcast_pending) VALUES (?,?,?,?,?,?)", id, eventId, e.urgent, body, now(), wakes);
        }
        return eventId;
    }

    /// The latest events, optionally of a type; `*` in the type is a wildcard.
    EventLine[] recent(long limit = 30, string type = null)
    {
        const sql = "SELECT id, type, summary, created_at FROM events " ~ (type.length ? "WHERE type LIKE ?" : "")
            ~ " ORDER BY id DESC LIMIT " ~ min(limit ? limit : 30, 200).to!string;
        return type.length ? db.list!EventLine(sql, type.replace("*", "%")) : db.list!EventLine(sql);
    }

    // ── broadcasts ──

    /// Send a short notice to people, a role's occupants or a ticket's watchers. Returns how many were told.
    long broadcast(Broadcast p)
    {
        const message = p.message.strip;
        if (!message.length || message.jsLength > 500) fail("Broadcast messages must contain 1–500 characters.");
        return db.tx({
            const sender = company.org.staff(p.by);
            if (sender.status != StaffStatus.active) fail("Only active staff can send broadcasts.");
            TicketId[] related;
            StaffId[] audience;
            static void include(T)(ref T[] set, T id)
            {
                if (!set.canFind(id)) set ~= id;
            }

            if (!p.ticket.isNull) include(related, company.tickets.get(p.ticket.get).id);
            foreach (selector; p.recipients.map!(r => r.strip))
            {
                auto role = selector.matchFirst(ctRegex!(`^@\[([a-z0-9][a-z0-9_-]*)\]$`, "i"));
                auto watched = selector.matchFirst(ctRegex!(`^#?t-(\d+)$`, "i"));
                if (!selector.matchFirst(ctRegex!(`^@[a-z0-9][a-z0-9_-]*$`, "i")).empty) include(audience, company.org.staff(selector).id);
                else if (!role.empty)
                    foreach (member; company.org.occupants(company.org.position(role[1].toLower).id)) include(audience, member.id);
                else if (!watched.empty)
                {
                    const ticketId = company.tickets.get(TicketId(parseId(watched[1]))).id;
                    include(related, ticketId);
                    foreach (row; db.all("SELECT staff_id FROM subscriptions WHERE target_type='ticket' AND target=?", ticketId.to!string))
                        include(audience, StaffId(row["staff_id"].get!long));
                }
                else fail(`Invalid recipient "` ~ selector ~ `". Use @handle, #T-123, or @[role-slug].`);
            }
            auto recipients = audience.filter!(id => id != sender.id && company.org.staff(id).status != StaffStatus.retired).array;
            if (!recipients.length) fail("No eligible recipients for this broadcast.");

            // The broadcast is about its ticket when it names exactly one, and otherwise about its sender.
            const about = !p.ticket.isNull ? p.ticket : related.length == 1 ? Nullable!TicketId(related[0]) : Nullable!TicketId.init;
            const references = related.map!(id => "T-" ~ id.to!string).join(", ");
            emit(Emit(type: BROADCAST_TYPE, entity: about.isNull ? company.refer(sender.id) : company.refer(about.get),
                actor: sender.id, summary: "@" ~ sender.handle ~ " sent a broadcast notice",
                noticeBody: "@" ~ sender.handle ~ (references.length ? " · " ~ references : "") ~ ": " ~ message, notify: recipients, explicitOnly: true,
                payload: Json(["delivery": Json(cast(string) p.delivery), "related_tickets": serializeToJson(related)])));
            return cast(long) recipients.length;
        });
    }

    /// Let an agent choose whether broadcasts may wake it while idle.
    bool setBroadcastWake(StaffId staffId, bool enabled)
    {
        const recipient = company.org.staff(staffId);
        if (recipient.kind != StaffKind.agent || recipient.status == StaffStatus.retired) fail("Only agents can opt in to broadcast wakes.");
        db.run("UPDATE staff SET broadcast_wake=? WHERE id=?", enabled, staffId);
        return enabled;
    }

    // ── watches ──

    /**
     * Follow an entity, a tag, a person or an event type. Only an event-type watch can be limited to a project, and
     * only an exact "ticket.created" watch to tickets created without an assignee. Following the same thing twice changes nothing.
     */
    string subscribe(StaffId staffId, Watch type, string target, string project = null, bool unassignedOnly = false)
    {
        if (unassignedOnly && (type != Watch.eventType || target != "ticket.created"))
            fail("The unassigned_only filter requires an exact ticket.created event_type subscription.");
        if (project !is null && type != Watch.eventType) fail("A project filter is only available for event_type subscriptions.");
        const projectId = project is null ? Nullable!ProjectId.init : Nullable!ProjectId(company.projects.get(project).id);

        string key;
        final switch (type)
        {
        case Watch.ticket, Watch.conversation, Watch.article, Watch.project:
            // A bare number or slug is read as a reference of the watched type.
            const prefix = type == Watch.ticket ? "T-" : type == Watch.conversation ? "C-" : type == Watch.article ? "kb:" : "P:";
            const r = company.links.resolve(target.matchFirst(ctRegex!`^[A-Za-z]+[:-]`).empty ? prefix ~ target : target);
            if (cast(string) r.kind != cast(string) type) fail(target ~ " is not a " ~ type);
            key = r.row.to!string;
            break;
        case Watch.staff: key = company.org.staff(target).id.to!string; break;
        case Watch.tag: key = normTag(target); break;
        case Watch.eventType, Watch.forgeRepo: key = target; break;
        }
        db.run("INSERT OR IGNORE INTO subscriptions (staff_id,target_type,target,created_at,project_id,unassigned_only) VALUES (?,?,?,?,?,?)",
            staffId, type, key, now(), projectId, unassignedOnly);
        return "Subscribed to " ~ type ~ " " ~ target ~ (projectId.isNull ? "" : " in " ~ company.links.label(company.refer(projectId.get)))
            ~ (unassignedOnly ? " (unassigned only)" : "");
    }

    void unsubscribe(StaffId staffId, SubscriptionId subscriptionId)
    {
        db.run("DELETE FROM subscriptions WHERE id=? AND staff_id=?", subscriptionId, staffId);
    }

    /// A person's watches, each target shown as people write it.
    Subscription[] subscriptions(StaffId staffId)
    {
        static struct Row
        {
            SubscriptionId id;
            Watch target_type;
            string target;
            Nullable!ProjectId project_id;
            bool unassigned_only;
        }

        Subscription[] result;
        foreach (row; db.list!Row("SELECT id, target_type, target, project_id, unassigned_only FROM subscriptions WHERE staff_id=? ORDER BY id", staffId))
        {
            auto s = Subscription(row.id, row.target_type, row.target, Nullable!string.init, row.unassigned_only);
            if (!row.project_id.isNull) s.project = company.links.label(company.refer(row.project_id.get));
            final switch (row.target_type)
            {
            case Watch.ticket: s.target = company.links.label(company.refer(Entity.ticket, row.target.to!long)); break;
            case Watch.conversation: s.target = company.links.label(company.refer(Entity.conversation, row.target.to!long)); break;
            case Watch.article: s.target = company.links.label(company.refer(Entity.article, row.target.to!long)); break;
            case Watch.project: s.target = company.links.label(company.refer(Entity.project, row.target.to!long)); break;
            case Watch.staff: s.target = "@" ~ company.org.staff(StaffId(row.target.to!long)).handle; break;
            case Watch.forgeRepo:
                auto repo = db.get("SELECT name FROM forge_account_repositories WHERE repo_id=? LIMIT 1", row.target);
                if (repo.found) s.target = repo["name"].get!string;
                break;
            case Watch.tag, Watch.eventType: break;
            }
            result ~= s;
        }
        return result;
    }

    // ── inbox ──

    /// A person's notices, newest first.
    Notice[] inbox(StaffId staffId, InboxOptions opts = InboxOptions.init)
    {
        static struct Row
        {
            NoticeId id;
            bool urgent;
            string body, created_at;
            bool read;
            string type;
            Nullable!ConversationId conversation_origin;
        }

        P[] params = [P(staffId)];
        if (opts.broadcasts_only) params ~= P(BROADCAST_TYPE);
        params ~= P(opts.limit);
        return db.list!Row(`SELECT n.id, n.urgent, n.body, n.created_at, n.read_at IS NOT NULL AS read, e.type,
            CASE WHEN e.type='collaboration.requested' AND e.entity_type='conversation' THEN e.entity_id END AS conversation_origin
            FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? ` ~ (opts.include_read ? "" : "AND n.read_at IS NULL") ~ `
            ` ~ (opts.broadcasts_only ? "AND e.type=?" : "") ~ `
            ` ~ (opts.collaborations_only ? "AND e.type='collaboration.requested'" : "") ~ ` ORDER BY n.id DESC LIMIT ?`, params)
            .map!(r => Notice(r.id, r.urgent, r.body, r.created_at, r.read, r.type,
                r.conversation_origin.get(ConversationId.init) > ConversationId.init ? company.refer(r.conversation_origin.get) : Ref.init))
            .array;
    }

    /// Mark every unread notice read, or only the given ones.
    void markRead(StaffId staffId, const NoticeId[] ids = null)
    {
        if (ids is null) db.run("UPDATE notices SET read_at=? WHERE staff_id=? AND read_at IS NULL", now(), staffId);
        else
            foreach (id; ids) db.run("UPDATE notices SET read_at=? WHERE id=? AND staff_id=?", now(), id, staffId);
    }

    /// Mark the collaboration requests in a range of notice IDs read.
    void markCollaborationRead(StaffId staffId, NoticeId fromId, NoticeId throughId)
    {
        if (!isSafeInteger(fromId.value) || fromId.value <= 0 || !isSafeInteger(throughId.value) || throughId < fromId)
            fail("collaborations_only requires positive integer from_id and through_id, with from_id <= through_id.");
        db.run(`UPDATE notices SET read_at=? WHERE staff_id=? AND id BETWEEN ? AND ? AND read_at IS NULL
            AND event_id IN (SELECT id FROM events WHERE type='collaboration.requested')`, now(), staffId, fromId, throughId);
    }

    // ── delivery by the host ──

    // With `ridingAlong`, only the notices that may travel with a wake that something else caused.
    private static string deliverable(bool ridingAlong)
    {
        return ridingAlong ? "AND (" ~ batchedNoticeSql() ~ " OR " ~ awarenessNoticeSql(QUIET_TYPES) ~ ")" : "";
    }

    /// A staff member's undelivered, unclaimed notices, urgent first, without marking anything. Broadcasts are delivered separately.
    PendingNotice[] peekNotices(StaffId staffId, bool ridingAlong = false)
    {
        return db.list!PendingNotice(`SELECT n.id, n.urgent, n.body, n.created_at, e.type, e.entity_type, e.entity_id, e.actor_id
            FROM notices n JOIN events e ON e.id=n.event_id
            WHERE n.staff_id=? AND n.delivered_at IS NULL AND n.claimed_session IS NULL AND e.type<>? ` ~ deliverable(ridingAlong)
            ~ ` ORDER BY n.urgent DESC, n.id`, staffId, BROADCAST_TYPE);
    }

    /// Collect a staff member's undelivered notices. With a session they are claimed for it; otherwise they are marked delivered and read.
    PendingNotice[] takeNotices(StaffId staffId, Nullable!SessionId claimSession = Nullable!SessionId.init, bool ridingAlong = false)
    {
        return db.tx({
            const taken = "n.staff_id=? AND n.delivered_at IS NULL AND n.claimed_session IS NULL AND EXISTS (SELECT 1 FROM events e WHERE e.id=n.event_id AND e.type<>? "
                ~ deliverable(ridingAlong) ~ ")";
            auto notices = peekNotices(staffId, ridingAlong);
            if (!claimSession.isNull) db.run("UPDATE notices AS n SET claimed_session=? WHERE " ~ taken, claimSession.get, staffId, BROADCAST_TYPE);
            else db.run("UPDATE notices AS n SET delivered_at=?, read_at=? WHERE " ~ taken, now(), now(), staffId, BROADCAST_TYPE);
            return notices;
        });
    }
}

unittest
{
    import std.algorithm : map;
    import std.array : array;
    import std.exception : collectExceptionMsg;
    import std.typecons : Nullable;

    import vibe.data.json : Json, parseJsonString;

    import headcount.db : now;
    import headcount.company : Company, testCompany, testPosition;
    import headcount.company.org : Hire;

    auto company = testCompany();
    scope (exit) company.db.close();
    auto director = company.testPosition("director", "Director", PositionId.init, "standing", true);
    company.testPosition("coder", "Coder", director, "worker");
    auto manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human, position: "director")).id;
    auto ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder")).id;
    auto bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent, position: "coder")).id;
    auto cy = company.org.hire(Hire(handle: "cy", kind: StaffKind.agent)).id;
    auto server = ProjectId(company.db.insert("INSERT INTO projects (slug,name,created_at,updated_at) VALUES ('server','Server',?,?)", now(), now()));
    auto web = ProjectId(company.db.insert("INSERT INTO projects (slug,name,created_at,updated_at) VALUES ('web','Web',?,?)", now(), now()));
    auto ticket = TicketId(company.db.insert("INSERT INTO tickets (kind,title,project_id,created_by,created_at,updated_at) VALUES ('task','Port',?,?,?,?)", server, manu, now(), now()));
    company.db.run("DELETE FROM events");

    StaffId[] told(EventId eventId)
    {
        return company.db.all("SELECT staff_id FROM notices WHERE event_id=? ORDER BY id", eventId).map!(r => StaffId(r["staff_id"].get!long)).array;
    }

    // Subscriptions: by entity, by event type family, by tag, by project filter, and unassigned-only.
    assert(company.events.subscribe(ada, Watch.ticket, "1") == "Subscribed to ticket 1");
    assert(company.events.subscribe(bob, Watch.eventType, "ticket.*", "P:web") == "Subscribed to event_type ticket.* in P:web");
    assert(company.events.subscribe(cy, Watch.tag, "#DLang") == "Subscribed to tag #DLang");
    assert(company.events.subscribe(manu, Watch.eventType, "ticket.created", null, true) == "Subscribed to event_type ticket.created (unassigned only)");
    company.events.subscribe(manu, Watch.staff, "@ada");
    company.events.subscribe(ada, Watch.ticket, "T-1"); // a repeat is ignored
    assert(collectExceptionMsg(company.events.subscribe(ada, Watch.ticket, "C-1")) == "No such conversation: C-1");
    assert(collectExceptionMsg(company.events.subscribe(ada, Watch.ticket, "P:web")) == "P:web is not a ticket");
    assert(collectExceptionMsg(company.events.subscribe(ada, Watch.ticket, "1", "P:web")) == "A project filter is only available for event_type subscriptions.");
    assert(collectExceptionMsg(company.events.subscribe(ada, Watch.eventType, "ticket.*", null, true))
        == "The unassigned_only filter requires an exact ticket.created event_type subscription.");

    auto subs = company.events.subscriptions(manu);
    assert(subs.length == 2 && subs[0].target == "ticket.created" && subs[0].unassigned_only && subs[1].target == "@ada");
    assert(company.events.subscriptions(bob)[0].project.get == "P:web" && company.events.subscriptions(ada)[0].target == "T-1");

    // The watcher and the tag follower hear of it; the project-filtered watcher of another project does not;
    // the actor never does. Explicit recipients come first.
    auto first = company.events.emit(Emit(type: "ticket.updated", entity: company.refer(ticket), actor: ada, summary: "changed",
        notify: [bob, StaffId.init, ada], tags: ["DLang"], payload: Json(["k": Json(1)])));
    assert(told(first) == [bob, manu, cy]); // manu follows @ada
    auto stored = parseJsonString(company.db.get("SELECT payload FROM events WHERE id=?", first)["payload"].get!string);
    assert(stored["k"] == 1 && stored["tags"][0] == "DLang" && stored["delivery"].type == Json.Type.undefined);

    // The unassigned-only watcher hears only of tickets created without an assignee.
    auto assigned = company.events.emit(Emit(type: "ticket.created", entity: company.refer(ticket), summary: "new",
        payload: Json(["assignee_id": ada.toJson])));
    assert(told(assigned) == [ada]);
    auto unassigned = company.events.emit(Emit(type: "ticket.created", entity: company.refer(ticket), summary: "new",
        payload: Json(["assignee_id": Json(null)])));
    assert(told(unassigned) == [ada, manu]);

    // Explicit-only skips subscribers; per-recipient bodies, exclusions and urgency apply; retired staff get nothing.
    company.org.retire(cy);
    auto direct = company.events.emit(Emit(type: "ticket.updated", entity: company.refer(ticket), summary: "s", noticeBody: "body",
        notify: [bob, cy, manu, ada], explicitOnly: true, urgent: true, excludeNoticeFor: Nullable!StaffId(manu),
        noticeBodyFor: [bob: "for bob"]));
    auto notices = company.db.all("SELECT staff_id, body, urgent FROM notices WHERE event_id=? ORDER BY id", direct);
    assert(notices.length == 2 && notices[0]["body"] == "for bob" && notices[1]["body"] == "body" && notices[1]["urgent"] == 1);

    // Awareness-only recipients and managers are recorded as lazy in the payload.
    auto lazily = company.events.emit(Emit(type: "worker.note", entity: company.refer(ada), actor: ada, summary: "s", notify: [bob, manu],
        fyiNotify: [bob], explicitOnly: true, lazyForManagers: true, delivery: Delivery.batched));
    stored = parseJsonString(company.db.get("SELECT payload FROM events WHERE id=?", lazily)["payload"].get!string);
    assert(stored["delivery"] == "batched" && stored["lazyFor"].length == 1 && stored["lazyFor"][0] == manu.value);

    // Inbox, reading, and host-side delivery.
    auto inbox = company.events.inbox(bob);
    assert(inbox.length == 3 && inbox[0].type == "worker.note" && !inbox[0].read && inbox[2].body == "changed");
    company.events.markRead(bob, [inbox[0].id]);
    assert(company.events.inbox(bob).length == 2 && company.events.inbox(bob, InboxOptions(include_read: true, limit: 1)).length == 1);
    auto pending = company.events.peekNotices(bob);
    assert(pending.length == 3 && pending[0].urgent && pending[0].body == "for bob" && pending[0].entity_type == Entity.ticket);
    // Piggyback delivery claims the notices that can ride along with a wake: the ticket and batched ones, not the urgent one.
    auto rode = company.events.takeNotices(bob, Nullable!SessionId(SessionId(42)), true);
    assert(rode.length == 2 && rode[0].body == "changed" && rode[1].type == "worker.note");
    assert(company.db.get("SELECT count(*) n FROM notices WHERE staff_id=? AND claimed_session=42", bob)["n"] == 2);
    assert(company.events.takeNotices(bob).length == 1 && company.events.peekNotices(bob).length == 0 && company.events.inbox(bob).length == 1);
    company.events.markRead(bob);
    assert(company.events.inbox(bob).length == 0);

    // Broadcasts reach people, role occupants and ticket watchers, but not the sender or retired staff.
    auto count = company.events.broadcast(Broadcast(by: manu, message: " runner down ", recipients: ["@bob", "@[coder]", "#T-1", "@bob", "@manu"]));
    assert(count == 2);
    auto sent = company.db.get("SELECT e.entity_type, e.entity_id, e.payload, n.body, n.broadcast_pending FROM notices n JOIN events e ON e.id=n.event_id WHERE e.type=? ORDER BY n.id LIMIT 1", BROADCAST_TYPE);
    assert(sent["entity_type"] == "ticket" && sent["entity_id"] == ticket.value && sent["body"] == "@manu · T-1: runner down" && sent["broadcast_pending"] == 0);
    assert(company.events.peekNotices(bob).length == 0 && company.events.inbox(bob, InboxOptions(broadcasts_only: true)).length == 1);
    company.events.broadcast(Broadcast(by: manu, message: "wake", recipients: ["@ada"], delivery: BroadcastDelivery.wakeAllIdle));
    assert(company.db.get("SELECT broadcast_pending p FROM notices ORDER BY id DESC LIMIT 1")["p"] == 1);
    assert(collectExceptionMsg(company.events.broadcast(Broadcast(by: manu, message: "", recipients: ["@ada"]))) == "Broadcast messages must contain 1–500 characters.");
    assert(collectExceptionMsg(company.events.broadcast(Broadcast(by: manu, message: "x", recipients: ["ada"]))) == `Invalid recipient "ada". Use @handle, #T-123, or @[role-slug].`);
    assert(collectExceptionMsg(company.events.broadcast(Broadcast(by: manu, message: "x", recipients: ["@manu", "@cy"]))) == "No eligible recipients for this broadcast.");

    assert(company.events.setBroadcastWake(ada, true) && company.org.staff(ada).broadcast_wake == 1);
    assert(collectExceptionMsg(company.events.setBroadcastWake(manu, true)) == "Only agents can opt in to broadcast wakes.");

    // Collaboration notices carry their conversation and are read by range.
    auto conv = ConversationId(company.db.insert("INSERT INTO conversations (title,kind,created_by,created_at,updated_at) VALUES ('Pair','chat',?,?,?)", manu, now(), now()));
    company.events.emit(Emit(type: "collaboration.requested", entity: company.refer(conv), actor: ada, summary: "pair?", notify: [manu], explicitOnly: true));
    auto asks = company.events.inbox(manu, InboxOptions(collaborations_only: true));
    assert(asks.length == 1 && asks[0].origin == company.refer(conv));
    assert(collectExceptionMsg(company.events.markCollaborationRead(manu, NoticeId(5), NoticeId(4))) == "collaborations_only requires positive integer from_id and through_id, with from_id <= through_id.");
    company.events.markCollaborationRead(manu, NoticeId(1), asks[0].id);
    assert(company.events.inbox(manu, InboxOptions(collaborations_only: true)).length == 0);

    company.events.unsubscribe(ada, company.events.subscriptions(ada)[0].id);
    assert(company.events.subscriptions(ada).length == 0);
    assert(company.events.recent(2).length == 2 && company.events.recent(30, "ticket.*").length == 4 && company.events.recent(0, "collaboration.requested").length == 1);
}

/**
 * Private chats between two people in different companies on one host.
 *
 * Each side keeps its own transcript under its own conversation and message IDs, joined only by a link both know.
 * A message is written to the sender's transcript and queued; the host then delivers it into the other company's
 * transcript and tells the person there. Nothing else crosses: a company never reads another's records, and a
 * reference in a message from the other side means something only over there.
 *
 * A peer chat belongs to its one local member. Nobody else in the company can read, list or find it.
 */
module headcount.company.peerchats;

import core.time : seconds;
import std.algorithm : any;
import std.conv : to;
import std.datetime : Clock, UTC;
import std.regex : ctRegex, matchFirst, replaceAll;
import std.string : strip;
import std.typecons : Nullable;
import std.uni : toLower;
import std.uuid : randomUUID;

import vibe.data.json : Json, parseJsonString;

import headcount.company : Company;
import headcount.company.conversations : OpenConversation;
import headcount.company.events : Emit;
import headcount.company.types;
import headcount.db : DB, found, now, P, timestamp;

/// One side of a chat that continues in another company.
struct PeerLink
{
    ConversationId conversation_id;
    string link; /// the same on both sides
    StaffId local_staff;
    string peer_company;
    long peer_staff; /// a staff ID in the other company
    string peer_handle;

    /// How the other person is written here.
    string peer() const => address(peer_company, peer_handle);
}

/// Where the newest message a chat is sending has got to.
enum PeerDelivery : string
{
    delivered = "delivered",
    queued = "queued",
    failed = "failed", /// it will be tried again
}

/// A conversation is visible to a reader unless it is someone else's peer chat. Binds the reader, or null for none.
enum VISIBLE = "NOT EXISTS (SELECT 1 FROM peer_chats pc WHERE pc.conversation_id=c.id AND pc.local_staff IS NOT ?)";

/// The reader to bind to `VISIBLE`: with none, only ordinary conversations are visible.
P reader(StaffId who) => who ? P(who) : P(null);

private enum REQUEST_WAIT_MS = 15_000, RETRY_SECONDS = 10, DELIVERIES_PER_PASS = 32, REQUESTS_PER_PASS = 16;
/// What a request that cannot be honoured is answered with, whatever was wrong with it.
enum REFUSED = "Cross-company chat request unavailable.";

private string address(string company, string handle) => "@" ~ company ~ ":" ~ handle;

private noreturn unavailable() => fail("Cross-company recipient unavailable.");

final class PeerChats
{
    private Company company;
    private DB db;

    /**
     * The company of that ID, when this host is running it; null otherwise. Set by a host that runs several
     * companies, which must call into this class on the thread that owns all of their databases.
     */
    Company delegate(string id) route;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// The link of a peer chat; null for an ordinary conversation.
    Nullable!PeerLink link(ConversationId id)
    {
        return db.one!PeerLink("SELECT * FROM peer_chats WHERE conversation_id=?", id);
    }

    /// The same for one caller, to whom another person's peer chat does not exist.
    Nullable!PeerLink link(ConversationId id, StaffId caller)
    {
        auto found = link(id);
        if (!found.isNull && found.get.local_staff != caller) fail("No such conversation: C-" ~ id.to!string);
        return found;
    }

    /// Who is in a peer chat, as its two addresses.
    string[] members(const PeerLink link)
    {
        return ["@" ~ company.org.staff(link.local_staff).handle, link.peer];
    }

    /// How far the oldest message still to be sent has got.
    PeerDelivery delivery(ConversationId id)
    {
        auto waiting = db.get("SELECT retry_at FROM peer_chat_outbox WHERE conversation_id=? ORDER BY id LIMIT 1", id);
        if (!waiting.found) return PeerDelivery.delivered;
        return waiting["retry_at"].type == Json.Type.null_ ? PeerDelivery.queued : PeerDelivery.failed;
    }

    /// Whether a list of members to open a conversation with names someone in another company.
    static bool addressed(const string[] members)
    {
        import std.string : indexOf;

        return members.any!(m => m.indexOf(':') >= 0);
    }

    // People write to anyone. An agent needs its current role's permission, and the call must come from its live session.
    private Staff sender(StaffId by, SessionId session)
    {
        const author = company.org.staff(by);
        if (author.status != StaffStatus.active || !author.deleted_at.isNull) unavailable();
        if (author.kind == StaffKind.human) return author;
        const live = company.sessions.active(by);
        if (session && (live.isNull || live.get.id != session)) unavailable();
        const seats = company.org.seatsOf(by);
        Nullable!Position role;
        if (!live.isNull && !live.get.position_id.isNull)
        {
            foreach (seat; seats)
                if (seat.id == live.get.position_id.get) role = seat;
        }
        else if (seats.length) role = seats[0];
        if (role.isNull || !role.get.cross_company_send || !role.get.deleted_at.isNull) fail("Your current role does not allow cross-company sends.");
        return author;
    }

    private ConversationId create(string link, StaffId local, string peerCompany, long peerStaff, string peerHandle, string title, string agenda)
    {
        const id = company.conversations.create(local, title, agenda, ConversationKind.chat, [local], null);
        db.run("INSERT INTO peer_chats (conversation_id,link,local_staff,peer_company,peer_staff,peer_handle) VALUES (?,?,?,?,?,?)",
            id, link, local, peerCompany, peerStaff, peerHandle);
        return id;
    }

    /// Open a chat with one person in another company, with its first message when there is one.
    ConversationId open(OpenConversation p)
    {
        return db.tx({
            const author = sender(p.by, p.session);
            auto named = p.members.length == 1 ? p.members[0].matchFirst(ctRegex!(`^@([A-Za-z0-9][A-Za-z0-9._-]{0,127}):([a-z0-9][a-z0-9_-]*)$`, "i")) : typeof(matchFirst("", ctRegex!``)).init;
            if (named.empty || p.kind != ConversationKind.chat || p.images.length || p.tags.length || p.about.length || !p.collaboration_id.isNull)
                fail("Use one @company:handle with text only. Peer chats do not accept tags, links or collaboration alerts.");
            const there = named[1].idup, handle = named[2].idup;
            if (there == company.context.id) fail("Use a plain @handle in your own company.");
            auto destination = route is null ? null : route(there);
            if (destination is null) unavailable();
            auto peer = destination.db.get("SELECT id,handle FROM staff WHERE handle=? AND deleted_at IS NULL AND status<>'retired'", handle.toLower);
            if (!peer.found) unavailable();
            const peerHandle = peer["handle"].get!string;
            const title = p.title.strip.length ? p.title.strip : address(company.context.id, author.handle) ~ " ↔ " ~ address(there, peerHandle);
            const id = create(randomUUID().toString, author.id, there, peer["id"].get!long, peerHandle, title, p.agenda);
            queue(id, author, p.message.length ? Nullable!string(p.message) : Nullable!string.init, true, p.urgent);
            return id;
        });
    }

    /// Post to a peer chat. The message is on record here at once and delivered by the host.
    MessageId post(const PeerLink link, StaffId by, string body, bool urgent, SessionId session)
    {
        return db.tx({
            const author = sender(by, session);
            auto peer = route is null ? null : route(link.peer_company);
            if (peer is null) unavailable();
            // Both transcripts keep one order: a reply waits while a message from the other side is still on its way.
            auto coming = peer.db.get("SELECT delivery FROM peer_chat_outbox JOIN peer_chats USING(conversation_id) WHERE link=? ORDER BY id DESC LIMIT 1", link.link);
            if (coming.found && !db.get("SELECT 1 FROM peer_chat_received WHERE delivery=?", coming["delivery"]).found)
                fail("An incoming message is still in transit. Try your reply again after delivery.");
            if (!body.strip.length) fail("A peer message needs text.");
            company.conversations.checkBurst(link.conversation_id, author);
            return queue(link.conversation_id, author, Nullable!string(body), false, urgent);
        });
    }

    private MessageId queue(ConversationId id, const Staff author, Nullable!string body, bool opening, bool urgent)
    {
        MessageId message;
        if (!body.isNull)
        {
            message = MessageId(db.insert("INSERT INTO messages (conversation_id,author_id,body,created_at) VALUES (?,?,?,?)", id, author.id, body.get, now()));
            company.conversations.index(id, message, Nullable!StaffId(author.id), body.get);
        }
        db.run("INSERT INTO peer_chat_outbox (delivery,conversation_id,message_id,opening,urgent) VALUES (?,?,?,?,?)",
            randomUUID().toString, id, message ? P(message) : P(null), opening, urgent);
        return message;
    }

    // What one delivery carries across.
    private static struct Delivery
    {
        string link, delivery;
        StaffId local_staff; /// the sender, in the sending company
        long peer_staff; /// the recipient, in the receiving company
        string peer_company, peer_handle;
        bool opening, urgent;
        string title, agenda;
        Nullable!string body;
        string created_at, handle;
        StaffKind kind;
    }

    /**
     * Deliver what is waiting, oldest first and one chat at a time. Nothing is written in the other company until
     * the sender's own transaction has committed, so this does nothing inside one. A delivery that fails is tried
     * again later; one whose acknowledgement was lost is recognised by the other side and not repeated.
     */
    void drain()
    {
        if (route is null || db.inTransaction) return;
        auto waiting = db.list!Delivery(`SELECT p.link, o.delivery, p.local_staff, p.peer_staff, p.peer_company, p.peer_handle, o.opening, o.urgent,
                c.title, c.agenda, m.body, COALESCE(m.created_at,c.created_at) created_at, s.handle, s.kind
            FROM peer_chat_outbox o JOIN peer_chats p USING(conversation_id)
            JOIN conversations c ON c.id=p.conversation_id JOIN staff s ON s.id=p.local_staff
            LEFT JOIN messages m ON m.id=o.message_id
            WHERE (o.retry_at IS NULL OR o.retry_at<=?) AND NOT EXISTS
              (SELECT 1 FROM peer_chat_outbox older WHERE older.conversation_id=o.conversation_id AND older.id<o.id)
            ORDER BY o.id LIMIT ?`, now(), DELIVERIES_PER_PASS);
        foreach (item; waiting)
        {
            try
            {
                auto destination = route(item.peer_company);
                if (destination is null) unavailable();
                destination.peerChats.receive(company.context.id, item);
                db.run("DELETE FROM peer_chat_outbox WHERE delivery=?", item.delivery);
            }
            catch (Exception)
                db.run("UPDATE peer_chat_outbox SET retry_at=? WHERE delivery=?", timestamp(Clock.currTime(UTC()) + RETRY_SECONDS.seconds), item.delivery);
        }
    }

    // Take one delivery from another company. The receipt is recorded with the notice, so a repeat changes nothing.
    private void receive(string from, const Delivery item)
    {
        db.tx({
            if (db.get("SELECT 1 FROM peer_chat_received WHERE delivery=?", item.delivery).found) return;
            const local = company.org.staff(StaffId(item.peer_staff));
            if (local.handle != item.peer_handle || !local.deleted_at.isNull || local.status == StaffStatus.retired) unavailable();
            auto known = db.one!PeerLink("SELECT * FROM peer_chats WHERE link=?", item.link);
            if (known.isNull && !item.opening) unavailable();
            if (!known.isNull && (known.get.local_staff != local.id || known.get.peer_company != from || known.get.peer_staff != item.local_staff.value)) unavailable();
            const id = known.isNull ? create(item.link, local.id, from, item.local_staff.value, item.handle, item.title, item.agenda) : known.get.conversation_id;
            const author = address(from, item.handle);
            MessageId message;
            if (!item.body.isNull)
            {
                message = MessageId(db.insert("INSERT INTO messages (conversation_id,remote_author,remote_kind,body,created_at) VALUES (?,?,?,?,?)",
                    id, author, item.kind, item.body.get, item.created_at));
                company.conversations.index(id, message, Nullable!StaffId.init, item.body.get);
            }
            const place = "C-" ~ id.to!string ~ (message ? ":" ~ message.to!string : "");
            const text = (item.body.isNull ? item.agenda.length ? item.agenda : item.title : item.body.get).replaceAll(ctRegex!`\s+`, " ").strip;
            company.events.emit(Emit(type: message ? "message.posted" : "conversation.opened", entity: company.refer(id), explicitOnly: true,
                notify: [local.id], urgent: item.urgent, summary: "Cross-company chat",
                noticeBody: author ~ " in " ~ place ~ " (cross-company, references belong to " ~ from ~ "): " ~ text.jsSlice(700) ~ (text.jsLength > 700 ? "…" : "")));
            db.run("INSERT INTO peer_chat_received (delivery,conversation_id) VALUES (?,?)", item.delivery, id);
        });
    }

    // ── sends asked for from another process ──
    //
    // A tool server that an agent's client runs as a command has only its own company's database open. It leaves
    // the send it was asked to make as a short-lived request there, signed with its session's token, and the host
    // makes the send.

    /// Whether a tool call writes to a peer chat.
    bool sends(string tool, Json args)
    {
        if (args.type != Json.Type.object) return false;
        if (tool == "conv_open")
        {
            if (args["members"].type != Json.Type.array) return false;
            foreach (member; args["members"])
                if (member.type == Json.Type.string && addressed([member.get!string])) return true;
            return false;
        }
        if (tool != "conv_post") return false;
        const conversation = args["conversation"];
        try
        {
            if (conversation.type == Json.Type.string) return !link(ConversationId(parseId(conversation.get!string))).isNull;
            if (conversation.type == Json.Type.int_) return !link(ConversationId(parseId(conversation.get!long))).isNull;
        }
        catch (HeadcountError) {}
        return false;
    }

    package(headcount) string proof(string token, SessionId session, string id, string expires, string intent)
    {
        import std.digest : toHexString, LetterCase;
        import std.digest.hmac : hmac;
        import std.digest.sha : SHA256;
        import std.string : representation;

        const signed = jsStringify(Json([Json(company.context.id), Json(session.value), Json(id), Json(expires), Json(intent)]));
        return signed.representation.hmac!SHA256(token.representation).toHexString!(LetterCase.lower).idup;
    }

    /// Ask the host to make a send for a session, and wait for what the tool answered. Blocks its thread.
    string request(SessionId session, string token, string tool, Json args)
    {
        import core.thread : Thread;
        import core.time : MonoTime, msecs;

        const id = randomUUID().toString, deadline = MonoTime.currTime + REQUEST_WAIT_MS.msecs;
        const expires = timestamp(Clock.currTime(UTC()) + REQUEST_WAIT_MS.msecs);
        const intent = Json(["name": Json(tool), "args": args]).toString; // signed and read back as this text, whatever its key order
        db.run("INSERT INTO peer_chat_requests (id,session_id,expires_at,intent,proof) VALUES (?,?,?,?,?)", id, session, expires, intent, proof(token, session, id, expires, intent));
        for (;;)
        {
            Thread.sleep(100.msecs);
            auto answer = db.get("SELECT result,error FROM peer_chat_requests WHERE id=?", id);
            const said = answer.found && (answer["result"].type == Json.Type.string || answer["error"].type == Json.Type.string);
            if (answer.found && !said && MonoTime.currTime < deadline) continue;
            db.run("DELETE FROM peer_chat_requests WHERE id=?", id);
            if (said && answer["result"].type == Json.Type.string) return answer["result"].get!string;
            if (said) fail(answer["error"].get!string);
            fail("Serve did not confirm the send. Check your conversation list before retrying.");
        }
    }

    /**
     * Make the sends other processes asked for. `call` runs a tool as a session's agent and gives its text. A
     * request must come from a running session and carry that session's proof, and may ask for nothing but a send.
     */
    void serveRequests(scope string delegate(StaffId staff, SessionId session, string tool, Json args) call)
    {
        foreach (row; db.all("SELECT id FROM peer_chat_requests WHERE (result IS NULL AND error IS NULL) OR expires_at<=? ORDER BY rowid LIMIT ?", now(), REQUESTS_PER_PASS))
        {
            const id = row["id"].get!string;
            try
                db.tx({
                    auto request = db.get("SELECT * FROM peer_chat_requests WHERE id=? AND result IS NULL AND error IS NULL", id);
                    if (!request.found || request["expires_at"].get!string <= now())
                    {
                        db.run("DELETE FROM peer_chat_requests WHERE id=? AND expires_at<=?", id, now());
                        return;
                    }
                    const session = SessionId(request["session_id"].get!long);
                    auto running = db.get("SELECT staff_id,token FROM sessions WHERE id=? AND status='running'", session);
                    const intent = request["intent"].get!string;
                    if (!running.found || running["token"].type != Json.Type.string || !running["token"].get!string.length
                        || request["proof"].get!string != proof(running["token"].get!string, session, id, request["expires_at"].get!string, intent)) fail(REFUSED);
                    const asked = parseJsonString(intent);
                    if (asked.type != Json.Type.object || asked["name"].type != Json.Type.string || !sends(asked["name"].get!string, asked["args"])) fail(REFUSED);
                    db.run("UPDATE peer_chat_requests SET result=? WHERE id=?", call(StaffId(running["staff_id"].get!long), session, asked["name"].get!string, asked["args"]), id);
                });
            catch (Exception e)
                db.run("UPDATE peer_chat_requests SET error=? WHERE id=? AND result IS NULL", cast(HeadcountError) e !is null ? e.msg : REFUSED, id);
        }
    }
}

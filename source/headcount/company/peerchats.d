/**
 * Private chats between two people in different companies, on one server or two.
 *
 * Each side keeps its own transcript under its own conversation and message IDs, joined only by a link both know.
 * A message is written to the sender's transcript and queued. It goes to the other company over the pair the two
 * have agreed (`headcount.pairs`), and there it is written into that company's transcript and its person is told.
 * Nothing else crosses: a company never reads another's records, and a reference in a message from the other side
 * means something only over there.
 *
 * Without a pair in use nothing is opened, sent or answered, whoever asks. What was already waiting when a pair
 * ended stays where it is: it is delivered to nobody and wakes nobody, and goes when the two are paired again.
 *
 * A peer chat belongs to its one local member. Nobody else in the company can read, list or find it.
 */
module headcount.company.peerchats;

import std.algorithm : any, canFind;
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
import headcount.db : DB, found, now, P, parseTime, timestamp;
import headcount.pairs : Command, Pair, PairUser, Party;

/// One side of a chat that continues in another company.
struct PeerLink
{
    ConversationId conversation_id;
    string link; /// the same on both sides
    StaffId local_staff;
    string peer_company; /// what the other company is called here
    long peer_staff; /// a staff ID in the other company; zero until that person has answered
    string peer_handle;
    Nullable!string peer_server, peer_uid; /// the other company's server and its own lasting ID; null while a chat from before pairs is tied to neither

    /// How the other person is written here.
    string peer() const => address(peer_company, peer_handle);
}

/// Where the oldest message a chat is still sending has got to.
enum PeerDelivery : string
{
    delivered = "delivered",
    queued = "queued",
    failed = "failed", /// the other server could not be reached; it will be tried again
    held = "held", /// the two companies are not paired at present
    refused = "refused", /// the other company will not take it
}

/// Whether more can be written in a chat with another company.
enum PeerSending : string
{
    open = "open",
    apart = "apart", /// the two companies are not paired at present: more can be written once they are
    closed = "closed", /// for good: the other company would not take the chat, or nobody can say which company it was with
}

/// What a company's managers are shown of its chats with one other company: how many, never whose or what.
struct PeerSummary
{
    string name; /// what the other company is called in those chats
    Nullable!string server, company; /// its server's ID and its own lasting ID, to pair with it by
    bool paired;
    long chats, waiting;
    Nullable!string since; /// when the oldest message still waiting was written
}

/// A conversation is visible to a reader unless it is someone else's peer chat. Binds the reader, or null for none.
enum VISIBLE = "NOT EXISTS (SELECT 1 FROM peer_chats pc WHERE pc.conversation_id=c.id AND pc.local_staff IS NOT ?)";

/// The reader to bind to `VISIBLE`: with none, only ordinary conversations are visible.
P reader(StaffId who) => who ? P(who) : P(null);

private enum REQUEST_WAIT_MS = 15_000, REQUESTS_PER_PASS = 16;
/// What a request that cannot be honoured is answered with, whatever was wrong with it.
enum REFUSED = "Cross-company chat request unavailable.";
/// What whoever writes in a chat is told while its two companies are not a pair.
enum APART = "The two companies are not paired at present. A manager of each has to agree to it before anything more is sent.";

/// What whoever reads or writes in a chat from before pairs is told when its other end could not be found. Whoever pairs with whom, it stays so.
enum UNTIED = "Nobody can say for certain any more which company this chat was with: it was begun before companies were paired. "
    ~ "Nothing more is sent in it. Start a new chat with the company you mean.";

private string address(string company, string handle) => "@" ~ company ~ ":" ~ handle;

private noreturn unavailable() => fail("Cross-company recipient unavailable.");

final class PeerChats : PairUser
{
    private Company company;
    private DB db;

    /**
     * The company that holds the other end of a chat made before companies were paired, as pairs know it; one
     * with no ID when the server cannot tell. Set by a server. Such a chat names the other company only by the
     * ID it had on this server then, and an ID is a name: the company may have gone since, and another have it.
     */
    Party delegate(const PeerLink chat) known;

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

    // The pair in use between this company and the one a chat is with, while both still agree to chat.
    private Nullable!Pair pairOf(const PeerLink link)
    {
        if (company.pairs is null || link.peer_server.isNull || link.peer_uid.isNull) return Nullable!Pair.init;
        auto pair = company.pairs.between(company.uid, link.peer_server.get, link.peer_uid.get);
        return !pair.isNull && pair.get.operations.canFind("chat") ? pair : Nullable!Pair.init;
    }

    /// Whether this company holds the other end of a chat: the same link, between the same two people.
    bool ends(string link, long mine, long theirs)
    {
        return db.get("SELECT 1 FROM peer_chats WHERE link=? AND local_staff=? AND peer_staff=?", link, mine, theirs).found;
    }

    // A chat made before companies were paired is tied, once, to the company the server knows to hold its other
    // end. One whose other end cannot be found stays untied: its company has gone or been renamed, or what began
    // it never arrived. Nothing more goes over it, whoever has that ID now and whatever pair is made with them.
    private void bind()
    {
        if (known is null) return;
        foreach (chat; db.list!PeerLink("SELECT * FROM peer_chats WHERE peer_uid IS NULL"))
        {
            const there = known(chat);
            if (there.company.length && there.server.length)
                db.run("UPDATE peer_chats SET peer_server=?, peer_uid=? WHERE conversation_id=? AND peer_uid IS NULL", there.server, there.company, chat.conversation_id);
        }
    }

    /// How far the oldest message still to be sent has got.
    PeerDelivery delivery(ConversationId id)
    {
        auto waiting = db.get("SELECT refused FROM peer_chat_outbox WHERE conversation_id=? ORDER BY id LIMIT 1", id);
        if (!waiting.found) return PeerDelivery.delivered;
        if (waiting["refused"].type == Json.Type.string) return PeerDelivery.refused;
        const peer = link(id);
        const pair = peer.isNull ? Nullable!Pair.init : pairOf(peer.get);
        if (pair.isNull) return PeerDelivery.held;
        return pair.get.trouble.length ? PeerDelivery.failed : PeerDelivery.queued;
    }

    /**
     * Whether more can be written in a peer chat now, why not when that is for good, how many of its messages have
     * yet to arrive, and whether the company it is with is known for certain. A chat whose company is not known is
     * closed, and no pair opens it: what waits in it waits until a manager gives it up.
     */
    void state(ConversationId id, out Nullable!PeerSending sending, out Nullable!string refused, out Nullable!long waiting, out Nullable!bool certain)
    {
        if (link(id).isNull) return;
        if (!db.inTransaction) bind();
        const peer = link(id).get;
        const why = refusal(id);
        certain = tied(peer);
        if (why.length) refused = why;
        else if (!certain.get) refused = UNTIED;
        sending = why.length || !certain.get ? PeerSending.closed : pairOf(peer).isNull ? PeerSending.apart : PeerSending.open;
        waiting = db.get("SELECT COUNT(*) n FROM peer_chat_outbox WHERE conversation_id=? AND refused IS NULL AND message_id IS NOT NULL", id)["n"].get!long;
    }

    // Whether a chat says which company it is with by the IDs that last.
    private static bool tied(const PeerLink link) => !link.peer_server.isNull && !link.peer_uid.isNull;

    /// Why the other company would not take what a chat sent; null when it took everything so far.
    string refusal(ConversationId id)
    {
        auto row = db.get("SELECT refused FROM peer_chat_outbox WHERE conversation_id=? AND refused IS NOT NULL ORDER BY id LIMIT 1", id);
        return row.found ? row["refused"].get!string : null;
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

    private ConversationId create(string link, StaffId local, string name, const Party peer, long peerStaff, string peerHandle, string title, string agenda)
    {
        const id = company.conversations.create(local, title, agenda, ConversationKind.chat, [local], null);
        db.run("INSERT INTO peer_chats (conversation_id,link,local_staff,peer_company,peer_staff,peer_handle,peer_server,peer_uid) VALUES (?,?,?,?,?,?,?,?)",
            id, link, local, name, peerStaff, peerHandle, peer.server, peer.company);
        return id;
    }

    /**
     * Open a chat with one person in a company this one is paired with, with its first message when there is one.
     * The company is named as this one calls it. Whether it has such a person is for it to say: when it has not,
     * the chat is refused over there and its author is told.
     */
    ConversationId open(OpenConversation p)
    {
        return db.tx({
            const author = sender(p.by, p.session);
            auto named = p.members.length == 1 ? p.members[0].matchFirst(ctRegex!(`^@([A-Za-z0-9][A-Za-z0-9._-]{0,127}):([a-z0-9][a-z0-9_-]*)$`, "i")) : typeof(matchFirst("", ctRegex!``)).init;
            if (named.empty || p.kind != ConversationKind.chat || p.images.length || p.tags.length || p.about.length || !p.collaboration_id.isNull)
                fail("Use one @company:handle with text only. Peer chats do not accept tags, links or collaboration alerts.");
            const there = named[1].idup, handle = named[2].idup.toLower;
            if (there == company.context.id) fail("Use a plain @handle in your own company.");
            auto pair = company.pairs is null ? Nullable!Pair.init : company.pairs.named(company.uid, there);
            if (pair.isNull || !pair.get.operations.canFind("chat"))
                fail("Your company is not paired with one it calls " ~ there ~ ". A manager of each company has to agree to it first.");
            const name = pair.get.name;
            const title = p.title.strip.length ? p.title.strip : address(company.context.id, author.handle) ~ " ↔ " ~ address(name, handle);
            const id = create(randomUUID().toString, author.id, name, pair.get.peer, 0, handle, title, p.agenda);
            queue(id, author, p.message.length ? Nullable!string(p.message) : Nullable!string.init, true, p.urgent);
            return id;
        });
    }

    /// Post to a peer chat. The message is on record here at once, and goes over the pair when it can.
    MessageId post(const PeerLink given, StaffId by, string body, bool urgent, SessionId session)
    {
        return db.tx({
            const author = sender(by, session);
            bind();
            const link = this.link(given.conversation_id).get;
            if (!tied(link)) fail(UNTIED);
            // Having written to each other before is no leave to go on: the two companies must be a pair now.
            if (pairOf(link).isNull) fail(APART);
            const why = refusal(link.conversation_id);
            if (why.length) fail("The other company did not accept this chat: " ~ why);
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

    /**
     * Have what is waiting carried over this company's pairs. Nothing is written in another company until the
     * sender's own transaction has committed, so this does nothing inside one.
     */
    void drain()
    {
        if (company.pairs is null || db.inTransaction) return;
        company.pairs.turn(company.uid);
    }

    private void tell(ConversationId id, StaffId who, string text)
    {
        company.events.emit(Emit(type: "message.posted", entity: company.refer(id), explicitOnly: true, notify: [who], summary: "Cross-company chat", noticeBody: text));
    }

    // ── what goes over a pair ──

    // What one delivery carries across.
    private static struct Delivery
    {
        string link, delivery;
        StaffId local_staff; /// the sender, in the sending company
        string peer_handle; /// whom it is for, in the receiving company
        bool opening, urgent;
        string title, agenda;
        Nullable!string body;
        string created_at, handle;
        StaffKind kind;
    }

    /// The deliveries waiting for the other company of a pair: oldest first, and of one chat only the oldest.
    Command[] waiting(const Pair pair, size_t most)
    {
        if (db.inTransaction) return null;
        bind();
        Command[] list;
        foreach (item; db.list!Delivery(`SELECT p.link, o.delivery, p.local_staff, p.peer_handle, o.opening, o.urgent,
                c.title, c.agenda, m.body, COALESCE(m.created_at,c.created_at) created_at, s.handle, s.kind
            FROM peer_chat_outbox o JOIN peer_chats p USING(conversation_id)
            JOIN conversations c ON c.id=p.conversation_id JOIN staff s ON s.id=p.local_staff
            LEFT JOIN messages m ON m.id=o.message_id
            WHERE p.peer_server=? AND p.peer_uid=? AND o.refused IS NULL AND NOT EXISTS
              (SELECT 1 FROM peer_chat_outbox older WHERE older.conversation_id=o.conversation_id AND older.id<o.id)
            ORDER BY o.id LIMIT ?`, pair.peer.server, pair.peer.company, cast(long) most))
        {
            auto payload = Json(["link": Json(item.link), "opening": Json(item.opening), "urgent": Json(item.urgent), "title": Json(item.title),
                "agenda": Json(item.agenda), "body": item.body.isNull ? Json(null) : Json(item.body.get), "created_at": Json(item.created_at),
                "handle": Json(item.handle), "kind": Json(cast(string) item.kind), "staff": Json(item.local_staff.value), "to": Json(item.peer_handle)]);
            list ~= Command(item.delivery, "chat", payload);
        }
        return list;
    }

    private enum OF_PAIR = " AND conversation_id IN (SELECT conversation_id FROM peer_chats WHERE peer_server=? AND peer_uid=?)";

    /// The other company has a delivery: it need not go again.
    void taken(const Pair pair, string id)
    {
        db.run("DELETE FROM peer_chat_outbox WHERE delivery=? AND refused IS NULL" ~ OF_PAIR, id, pair.peer.server, pair.peer.company);
    }

    /// The other company will not take a delivery. It stays on record as refused, nothing after it in its chat goes, and its author is told.
    void refused(const Pair pair, string id, string why)
    {
        auto row = db.get("SELECT conversation_id FROM peer_chat_outbox WHERE delivery=? AND refused IS NULL" ~ OF_PAIR, id, pair.peer.server, pair.peer.company);
        if (!row.found) return;
        const chat = link(ConversationId(row["conversation_id"].get!long)).get;
        const text = why.strip.length ? why.strip.jsSlice(300) : "No reason was given.";
        db.tx({
            db.run("UPDATE peer_chat_outbox SET refused=? WHERE delivery=?", text, id);
            tell(chat.conversation_id, chat.local_staff, chat.peer ~ " was not sent what you wrote in C-" ~ chat.conversation_id.to!string ~ ": their company did not accept it. " ~ text);
        });
    }

    /**
     * Take one delivery from the other company of a pair. The receipt is recorded with the notice, so a repeat
     * changes nothing. What is wrong with a delivery refuses it for good: the sender is told, and does not try again.
     */
    void take(const Pair pair, const Command command)
    {
        const p = command.payload;
        if (p.type != Json.Type.object || !command.id.length || command.id.length > 64) unavailable();
        string text(string key, size_t most)
        {
            const value = p[key];
            if (value.type != Json.Type.string || value.get!string.length > most) unavailable();
            return value.get!string;
        }

        const link = text("link", 64), handle = text("handle", 64), title = text("title", 2000), written = text("created_at", 40), kind = text("kind", 5);
        const agenda = p["agenda"].type == Json.Type.string ? text("agenda", 20_000) : null;
        const body = p["body"].type == Json.Type.string ? Nullable!string(text("body", 400_000)) : Nullable!string.init;
        const opening = p["opening"].type == Json.Type.bool_ && p["opening"].get!bool, urgent = p["urgent"].type == Json.Type.bool_ && p["urgent"].get!bool;
        if (!link.length || handle.matchFirst(ctRegex!`^[a-z0-9][a-z0-9_-]*$`).empty || !["agent", "human"].canFind(kind) || p["staff"].type != Json.Type.int_
            || p["staff"].get!long <= 0) unavailable();
        const staff = p["staff"].get!long, at = parseTime(written).isNull ? now() : written;
        bind();
        db.tx({
            if (db.get("SELECT 1 FROM peer_chat_received WHERE delivery=?", command.id).found) return;
            auto known = db.one!PeerLink("SELECT * FROM peer_chats WHERE link=?", link);
            ConversationId id;
            StaffId local;
            string name;
            if (known.isNull)
            {
                // A chat begins with whoever the other company asks for, if this company has such a person.
                if (!opening) unavailable();
                auto wanted = db.get("SELECT id FROM staff WHERE handle=? AND deleted_at IS NULL AND status<>'retired'", text("to", 64).toLower);
                if (!wanted.found) unavailable();
                local = StaffId(wanted["id"].get!long);
                name = pair.name;
                id = create(link, local, name, pair.peer, staff, handle, title, agenda);
            }
            else
            {
                // It goes on only between the two it began with, and only from the company it is with.
                const chat = known.get;
                if (chat.peer_server.isNull || chat.peer_uid.isNull || chat.peer_server.get != pair.peer.server || chat.peer_uid.get != pair.peer.company) unavailable();
                if (chat.peer_staff ? chat.peer_staff != staff : chat.peer_handle != handle) unavailable();
                const member = company.org.staff(chat.local_staff);
                if (!member.deleted_at.isNull || member.status == StaffStatus.retired) unavailable();
                if (!chat.peer_staff) db.run("UPDATE peer_chats SET peer_staff=?, peer_handle=? WHERE conversation_id=?", staff, handle, chat.conversation_id);
                id = chat.conversation_id;
                local = chat.local_staff;
                name = chat.peer_company;
            }
            const author = address(name, handle);
            MessageId message;
            if (!body.isNull)
            {
                message = MessageId(db.insert("INSERT INTO messages (conversation_id,remote_author,remote_kind,body,created_at) VALUES (?,?,?,?,?)",
                    id, author, kind, body.get, at));
                company.conversations.index(id, message, Nullable!StaffId.init, body.get);
            }
            const place = "C-" ~ id.to!string ~ (message ? ":" ~ message.to!string : "");
            const said = (body.isNull ? agenda.length ? agenda : title : body.get).replaceAll(ctRegex!`\s+`, " ").strip;
            company.events.emit(Emit(type: message ? "message.posted" : "conversation.opened", entity: company.refer(id), explicitOnly: true,
                notify: [local], urgent: urgent, summary: "Cross-company chat",
                noticeBody: author ~ " in " ~ place ~ " (cross-company, references belong to " ~ name ~ "): " ~ said.jsSlice(700) ~ (said.jsLength > 700 ? "…" : "")));
            db.run("INSERT INTO peer_chat_received (delivery,conversation_id) VALUES (?,?)", command.id, id);
        });
    }

    // ── what a manager sees and may do ──

    /**
     * The other companies this one has chats with: whether each is paired with it now, how many chats there are
     * and how many messages still wait to go. A manager finds here whom to pair with for chats from before
     * pairs, and what is held while two companies are not a pair. Chats whose other end could not be found
     * are listed by the name they were written to, with no IDs: there is nobody to pair with for those.
     */
    PeerSummary[] peers()
    {
        if (!db.inTransaction) bind();
        PeerSummary[] list;
        foreach (row; db.all(`SELECT p.peer_company name, p.peer_server server, p.peer_uid company, COUNT(DISTINCT p.conversation_id) chats, COUNT(o.id) waiting,
                MIN(CASE WHEN o.id IS NOT NULL THEN COALESCE(m.created_at,c.created_at) END) since
            FROM peer_chats p JOIN conversations c ON c.id=p.conversation_id
            LEFT JOIN peer_chat_outbox o ON o.conversation_id=p.conversation_id AND o.refused IS NULL LEFT JOIN messages m ON m.id=o.message_id
            GROUP BY p.peer_company, p.peer_server, p.peer_uid ORDER BY p.peer_company, p.peer_uid`))
        {
            PeerSummary one;
            one.name = row["name"].get!string;
            if (row["server"].type == Json.Type.string) one.server = row["server"].get!string;
            if (row["company"].type == Json.Type.string) one.company = row["company"].get!string;
            one.paired = company.pairs !is null && !one.server.isNull && !one.company.isNull && !company.pairs.between(company.uid, one.server.get, one.company.get).isNull;
            one.chats = row["chats"].get!long;
            one.waiting = row["waiting"].get!long;
            if (row["since"].type == Json.Type.string) one.since = row["since"].get!string;
            list ~= one;
        }
        return list;
    }

    /**
     * Give up what waits to go to a company this one is not paired with, for a manager. Each author is told that
     * what they wrote was not delivered. What the other company already has stays as it is, on both sides.
     * Says how many messages were given up.
     */
    long drop(string name, string server, string uid, StaffId by)
    {
        return db.tx({
            bind();
            if (company.pairs !is null && server.length && uid.length && !company.pairs.between(company.uid, server, uid).isNull)
                fail("These two companies are paired: what waits is on its way.");
            const dropper = company.org.staff(by).handle;
            long gone;
            foreach (row; db.all(`SELECT p.conversation_id id, p.local_staff staff, p.peer_handle handle, COUNT(o.id) n FROM peer_chats p
                JOIN peer_chat_outbox o ON o.conversation_id=p.conversation_id AND o.refused IS NULL
                WHERE p.peer_company=? AND p.peer_server IS ? AND p.peer_uid IS ? GROUP BY p.conversation_id`, name, server.length ? P(server) : P(null), uid.length ? P(uid) : P(null)))
            {
                const id = ConversationId(row["id"].get!long), n = row["n"].get!long;
                db.run("DELETE FROM peer_chat_outbox WHERE conversation_id=? AND refused IS NULL", id);
                tell(id, StaffId(row["staff"].get!long), address(name, row["handle"].get!string) ~ " was not sent " ~ (n == 1 ? "the last message" : "the last " ~ n.to!string ~ " messages")
                    ~ " you wrote in C-" ~ id.to!string ~ ": the two companies were not paired, and @" ~ dropper ~ " gave up what was waiting.");
                gone += n;
            }
            return gone;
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

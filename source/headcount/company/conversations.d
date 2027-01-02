/// Conversations: who is in them, posting with mentions and images, reading windows and the paged index.
module headcount.company.conversations;

import std.algorithm : any, canFind, filter, map, reverse;
import std.array : array, join;
import std.base64 : Base64URLNoPadding;
import std.conv : to;
import std.digest.sha : LetterCase, sha256Of, toHexString;
import std.file : exists, mkdirRecurse, remove, rename, write;
import std.format : format;
import std.path : buildPath;
import std.random : uniform;
import std.regex : ctRegex, matchAll, matchFirst, regex, replaceAll;
import std.string : strip, stripRight;
import std.typecons : Nullable;
import std.uni : toLower;

import vibe.data.json : Json, parseJsonString, serializeToJson;
import vibe.data.serialization : embedNullable, optional;

import headcount.db : DB, found, ftsQuery, isSafeInteger, now, P;
import headcount.wire : fromBase64Url;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.peerchats : PeerChats, PeerDelivery, PeerSending, reader, VISIBLE;
import headcount.company.requests : Request;
import headcount.company.types;

/// An image to post with a message, already read into memory.
struct ImageFile
{
    string name;
    const(ubyte)[] bytes;
}

/// The type of an image by its content.
struct ImageType
{
    string mime, ext;
}

/// A conversation to open.
struct OpenConversation
{
    StaffId by;
    string title, agenda;
    ConversationKind kind = ConversationKind.chat;
    string[] members; /// handles
    string message;
    string[] tags, about;
    bool urgent;
    ImageFile[] images;
    Nullable!string collaboration_id; /// a retry with the same key and intent returns the first conversation
    SessionId session; /// the agent session opening it, when one is
}

/// A problem raised with someone who can settle it.
struct Escalation
{
    StaffId by;
    string subject, body;
    string to; /// "manager" or empty for their managers, "human" for the nearest person, or a handle
    Nullable!bool urgent; /// urgent unless said otherwise
    TicketId ticket;
    string[] invite; /// others who should be in the discussion
    bool blockTicket;
}

/// Where an escalation went.
struct Escalated
{
    string conversation, escalated_to;
}

/// Which part of a transcript to read.
struct ReadOptions
{
    Nullable!MessageId after_id, before_id, around_id;
    Nullable!long limit, before, after;
    bool trackRead = true;
}

/// A group chat someone has unread messages in.
struct UnreadChat
{
    ConversationId id;
    string title;
    long unread;
}

/// One message of a transcript.
struct Message
{
    MessageId id;
    string author, at, body;
}

/// Where a window around one message sits in its transcript.
struct Window
{
    MessageId around_id;
    long before, after;
    bool more_before, more_after;
}

/// A conversation's header with the part of its transcript that was read.
struct Transcript
{
    string id, title;
    ConversationKind kind;
    ConversationStatus status;
    Nullable!string agenda, summary;
    string[] tags, members, about;
    long total_messages;
    Message[] messages;
    @optional @embedNullable Nullable!Window window; /// only when the read was centred on a message
    @optional @embedNullable Nullable!bool cross_company; /// only on a chat with someone in another company
    @optional @embedNullable Nullable!PeerDelivery delivery; /// ditto: how far its newest message has got
    @optional @embedNullable Nullable!PeerSending sending; /// ditto: whether more can be written in it now
    @optional @embedNullable Nullable!string refused; /// ditto: why no more can ever be written in it, when that is so
    @optional @embedNullable Nullable!long waiting; /// ditto: how many of its messages have yet to arrive
    @optional @embedNullable Nullable!bool certain; /// ditto: false when nobody can say any more which company it is with
}

/// A conversation as an index lists it.
struct ConversationLine
{
    string id, title;
    ConversationKind kind;
    ConversationStatus status;
    string updated_at;
    Nullable!string summary;
    long messages;
    string[] tags, members;
    @optional @embedNullable Nullable!bool cross_company; /// only on a chat with someone in another company
    @optional @embedNullable Nullable!PeerDelivery delivery; /// ditto: how far its newest message has got
}

/// Which conversations to list.
struct ConversationFilter
{
    StaffId reader; /// who is asking; another person's cross-company chat is not listed
    StaffId member; /// staff ID, zero for anyone
    Nullable!ConversationKind kind;
    Nullable!ConversationStatus status;
    string[] tags;
    long limit = 30;
}

/// Which conversations an index page draws from.
enum IndexMode : string
{
    mine = "mine", /// the caller's own
    discover = "discover", /// anyone's, by search only
}

/// Which page of the conversation index to read.
struct ConversationPage
{
    StaffId member; /// staff ID, zero for an unbound caller
    IndexMode mode;
    string query;
    Nullable!ConversationStatus status;
    string cursor; /// from the previous page; bound to the query it came from
    long limit = 40;
}

/// One page of the conversation index.
struct IndexPage
{
    ConversationLine[] rows;
    Nullable!string nextCursor;
    bool hasMore;
    bool searchRequired; /// discovery lists nothing until there is something to search for
}

enum IMAGE_MAX_BYTES = 5 * 1024 * 1024, IMAGES_PER_MESSAGE = 4;
/// An agent opens or grows a chat to at most this many people. Past AGENT_BURST agent messages within
/// AGENT_BURST_MINUTES and no human among them, agents are paused in that conversation.
enum MAX_AGENT_CHAT = 5, AGENT_BURST = 12, AGENT_BURST_MINUTES = 10;
/// What an agent mentioned from outside a conversation is shown of it.
enum MENTION_CONTEXT = 5, MENTION_CONTEXT_CHARS = 1500;
enum AROUND_DEFAULT = 0, AROUND_MAX = 100;

/// The type of an image by its content, never by its name or a claimed type: png, jpeg, gif, webp only.
Nullable!ImageType sniffImage(const(ubyte)[] b)
{
    static immutable ubyte[] png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    auto text = cast(const(char)[]) b;
    if (b.length >= 8 && b[0 .. 8] == png) return Nullable!ImageType(ImageType("image/png", "png"));
    if (b.length >= 3 && b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff) return Nullable!ImageType(ImageType("image/jpeg", "jpg"));
    if (b.length >= 6 && (text[0 .. 6] == "GIF87a" || text[0 .. 6] == "GIF89a")) return Nullable!ImageType(ImageType("image/gif", "gif"));
    if (b.length >= 12 && text[0 .. 4] == "RIFF" && text[8 .. 12] == "WEBP") return Nullable!ImageType(ImageType("image/webp", "webp"));
    return Nullable!ImageType.init;
}

/// An image name that reads well in a marker and cannot break out of its brackets or onto another line.
package string markerName(string name, string ext)
{
    auto t = name.replaceAll(ctRegex!`[\[\]\r\n\t]`, " ").replaceAll(ctRegex!`\s+`, " ").strip.jsSlice(80);
    return t.length ? t : "image." ~ ext;
}

final class Conversations
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /**
     * Who a new message notifies, besides anyone it @mentions. In a chat of two everyone; in a group chat an agent's
     * message reaches the humans and the author of the message it follows, not every agent in the room: each wake of a
     * long agent session re-reads its whole context. A human's message still reaches the whole room. The others see it
     * as unread the next time they are woken (unreadGroups).
     */
    StaffId[] messageAudience(ConversationId convId, StaffId authorId, MessageId messageId)
    {
        auto all = members(convId);
        if (all.length <= 2 || company.org.staff(authorId).kind == StaffKind.human) return all.filter!(m => m.status != StaffStatus.retired).map!(m => m.id).array;
        auto prev = db.get("SELECT author_id FROM messages WHERE conversation_id=? AND id<? ORDER BY id DESC LIMIT 1", convId, messageId);
        auto audience = all.filter!(m => m.kind == StaffKind.human).map!(m => m.id).array;
        // The author being answered is woken only if a member: a guest who answered a mention is not drawn back in.
        if (prev.found)
        {
            auto answered = StaffId(prev["author_id"].get!long);
            if (answered != authorId && all.any!(m => m.id == answered && m.status != StaffStatus.retired)) audience ~= answered;
        }
        return audience;
    }

    /// Group chats with messages this person has not read and was not woken for: a line in their next wake-up.
    UnreadChat[] unread(StaffId staffId)
    {
        return db.list!UnreadChat(`SELECT c.id, c.title, (SELECT COUNT(*) FROM messages x WHERE x.conversation_id=c.id AND x.id>m.last_read_id AND x.author_id<>?) AS unread
            FROM conversations c JOIN conversation_members m ON m.conversation_id=c.id AND m.staff_id=?
            WHERE (SELECT COUNT(*) FROM conversation_members y WHERE y.conversation_id=c.id) > 2 AND c.status<>'concluded'`, staffId, staffId)
            .filter!(c => c.unread > 0).array;
    }

    /**
     * What an agent mentioned from outside a conversation receives: the mention and the few messages before it,
     * trimmed, not the whole history. It can page back from where this window starts if it needs more.
     */
    private string mentionBrief(ConversationId convId, string title, StaffId authorId, MessageId messageId, string body)
    {
        // Newest first: the messages nearest the mention are kept when the budget runs out.
        static struct Earlier
        {
            MessageId id;
            string handle, body;
        }

        auto before = db.list!Earlier("SELECT x.id, s.handle, x.body FROM messages x JOIN staff s ON s.id=x.author_id WHERE x.conversation_id=? AND x.id<? ORDER BY x.id DESC LIMIT ?",
            convId, messageId, MENTION_CONTEXT);
        size_t budget = MENTION_CONTEXT_CHARS;
        string[] lines;
        MessageId from = messageId;
        foreach (m; before)
        {
            auto line = "  @" ~ m.handle ~ ": " ~ excerpt(m.body, 300);
            if (line.jsLength > budget) break;
            budget -= line.jsLength;
            lines = line ~ lines;
            from = m.id;
        }
        auto older = db.get("SELECT COUNT(*) n FROM messages WHERE conversation_id=? AND id<?", convId, from)["n"].get!long;
        auto author = "@" ~ company.org.staff(authorId).handle, conv = "C-" ~ convId.to!string, post = conv ~ ":" ~ messageId.to!string;
        string[] text = [author ~ " mentioned you in " ~ post ~ ` "` ~ title ~ `", a conversation you are not in.`];
        if (lines.length) text ~= "The " ~ lines.length.to!string ~ " message" ~ (lines.length > 1 ? "s" : "") ~ " before it:" ~ lines;
        text ~= "→ " ~ author ~ ": " ~ excerpt(body, 700);
        text ~= "You may answer once with conv_post in " ~ conv ~ "; you do not join it." ~ (older
            ? " " ~ older.to!string ~ " earlier message" ~ (older > 1 ? "s are" : " is")
                ~ " not shown: only if you cannot answer without them, read more around the post with conv_read " ~ post
                ~ " and before (at most " ~ AROUND_MAX.to!string ~ "), or page back with conv_read " ~ conv ~ " before_id "
                ~ from.to!string ~ " and a limit."
            : "");
        return text.join("\n");
    }

    bool isMember(ConversationId convId, StaffId staffId)
    {
        return db.get("SELECT 1 FROM conversation_members WHERE conversation_id=? AND staff_id=?", convId, staffId).found;
    }

    /// Mentions of this person in a conversation, newest first (message IDs).
    private MessageId[] mentionIds(ConversationId convId, Staff s)
    {
        auto re = regex("@" ~ s.handle ~ "(?![a-z0-9_-])"); // handles are [a-z0-9_-]: nothing to escape
        return db.all("SELECT id, body FROM messages WHERE conversation_id=? AND author_id<>? AND body LIKE ? ORDER BY id DESC", convId, s.id, "%@" ~ s.handle ~ "%")
            .filter!(m => !m["body"].get!string.matchFirst(re).empty).map!(m => MessageId(m["id"].get!long)).array;
    }

    /// Has this person been mentioned here since they last posted? Each mention allows a non-member one answer.
    private bool mentionedSince(ConversationId convId, Staff s)
    {
        auto own = db.get("SELECT MAX(id) AS id FROM messages WHERE conversation_id=? AND author_id=?", convId, s.id)["id"];
        auto mentions = mentionIds(convId, s);
        return mentions.length && mentions[0] > MessageId(own.type == Json.Type.int_ ? own.get!long : 0);
    }

    private bool everMentioned(ConversationId convId, Staff s)
    {
        return mentionIds(convId, s).length > 0;
    }

    Staff[] members(ConversationId convId)
    {
        return db.list!Staff("SELECT s.* FROM staff s JOIN conversation_members m ON m.staff_id=s.id WHERE m.conversation_id=? ORDER BY m.joined_at", convId);
    }

    string[] memberHandles(ConversationId convId)
    {
        return members(convId).map!(m => "@" ~ m.handle).array;
    }

    package void enter(ConversationId convId, StaffId staffId)
    {
        db.run("INSERT OR IGNORE INTO conversation_members (conversation_id,staff_id,joined_at) VALUES (?,?,?)", convId, staffId, now());
    }

    /// Open a conversation with its first message, or silently when there is none. Returns its ID.
    /**
     * Open an urgent discussion of a problem with the caller's managers, the nearest person, or someone named,
     * and note it on the ticket it concerns.
     */
    Escalated escalate(Escalation p)
    {
        import headcount.company.tickets : TicketPatch;

        return db.tx({
            const me = company.org.staff(p.by);
            Staff[] targets;
            if (!p.to.length || p.to == "manager") targets = company.org.managersOf(me);
            else if (p.to != "human") targets = [company.org.staff(p.to)];
            if (!targets.length && (!p.to.length || p.to == "manager" || p.to == "human"))
            {
                auto human = company.org.nearestHuman(me);
                if (!human.isNull) targets = [human.get];
            }
            targets = targets.filter!(t => t.id != me.id).array;
            if (!targets.length) fail("Nobody to escalate to: no manager or human found. Use staff_list and name someone with `to`.");
            const names = targets.map!(t => "@" ~ t.handle).join(", ");
            OpenConversation open = {by: p.by, kind: ConversationKind.escalation, title: "Escalation: " ~ excerpt(p.subject, 120), members: targets.map!(t => t.handle).array ~ p.invite,
                tags: ["escalation"], urgent: p.urgent.get(true), about: p.ticket ? ["T-" ~ p.ticket.to!string] : null, message: p.body};
            const conv = "C-" ~ start(open).to!string;
            company.events.emit(Emit(type: "escalation.raised", entity: company.refer(ConversationId(conv[2 .. $].to!long)), actor: p.by, urgent: true, tags: ["escalation"],
                summary: "@" ~ me.handle ~ " escalated to " ~ names ~ ": " ~ p.subject ~ " (" ~ conv ~ ")"));
            if (p.ticket)
            {
                company.tickets.note(p.ticket, p.by, "Escalated to " ~ names ~ " in " ~ conv ~ ": " ~ excerpt(p.subject, 120));
                if (p.blockTicket) company.tickets.update(p.ticket, p.by, TicketPatch(status: Nullable!TicketStatus(TicketStatus.blocked)));
            }
            return Escalated(conv, names);
        });
    }

    ConversationId start(OpenConversation p)
    {
        if (PeerChats.addressed(p.members)) return company.peerChats.open(p);
        if (p.images.length) checkImages(p.images); // refuse before anything is created
        return db.tx({
            StaffId[] others;
            foreach (handle; p.members)
            {
                auto id = company.org.staff(handle).id;
                if (id != p.by && !others.canFind(id)) others ~= id;
            }
            if (!others.length) fail("A conversation needs at least one other member");
            auto opener = company.org.staff(p.by);
            if (opener.kind == StaffKind.agent && others.length + 1 > MAX_AGENT_CHAT)
                fail("An agent can open a chat of at most " ~ MAX_AGENT_CHAT.to!string
                    ~ " people. Talk to the one or two people who must act; tell the rest on the ticket, or ask a human to set up a larger group.");
            string intent;
            Nullable!StaffId collaborator;
            if (!p.collaboration_id.isNull)
            {
                auto key = p.collaboration_id.get;
                auto recipient = company.org.staff(others[0]);
                if (!key.strip.length || key.jsLength > 128) fail("collaboration_id must be nonblank and at most 128 characters.");
                if (opener.kind != StaffKind.agent || opener.status != StaffStatus.active || others.length != 1 || recipient.kind != StaffKind.human
                    || recipient.status != StaffStatus.active)
                    fail("A collaboration opening requires an active agent and exactly one active human.");
                if (p.kind != ConversationKind.chat || !p.title.strip.length || !p.message.strip.length)
                    fail("A collaboration opening needs a purpose title and opening message in a 1:1 chat.");
                string hex(const(ubyte)[] data)
                {
                    return toHexString!(LetterCase.lower)(sha256Of(data)).idup;
                }

                auto images = p.images.map!(img => Json([Json(img.name), Json(hex(img.bytes))])).array;
                intent = hex(cast(const(ubyte)[]) jsStringify(Json([recipient.id.toJson, Json(p.title.strip), Json(p.agenda), Json(p.message),
                    serializeToJson(p.tags), serializeToJson(p.about), Json(images), Json(p.urgent)])));
                // The transaction already holds the write lock: retries on other connections cannot pass this lookup together.
                // The key is remembered only as long as this event row.
                auto prior = db.get(`SELECT entity_id, json_extract(payload,'$.intent_hash') AS intent_hash
                    FROM events WHERE type='collaboration.requested' AND actor_id=? AND json_extract(payload,'$.collaboration_id')=? LIMIT 1`, p.by, key);
                if (prior.found)
                {
                    if (prior["intent_hash"] != intent) fail("collaboration_id already used with different intent.");
                    return get(ConversationId(prior["entity_id"].get!long)).id;
                }
                collaborator = recipient.id;
            }
            // Untitled chats are named after the people in them.
            auto title = p.title.strip.length ? p.title.strip
                : others.length == 1 ? "@" ~ opener.handle ~ " ↔ @" ~ company.org.staff(others[0]).handle
                : (p.by ~ others).map!(id => "@" ~ company.org.staff(id).handle).join(", ");
            auto id = create(p.by, title, p.agenda, p.kind, p.by ~ others, p.tags);
            auto conv = "C-" ~ id.to!string;
            foreach (reference; p.about) company.links.link(conv, reference, p.by);
            if (!collaborator.isNull)
                company.events.emit(Emit(type: "collaboration.requested", entity: company.refer(id), actor: p.by,
                    notify: [collaborator.get], urgent: p.urgent, tags: p.tags,
                    payload: Json(["collaboration_id": Json(p.collaboration_id.get), "intent_hash": Json(intent)]),
                    summary: "@" ~ opener.handle ~ " requests collaboration in " ~ conv ~ ` "` ~ title ~ `": ` ~ excerpt(p.message, 700)));
            if (p.message.length || p.images.length) post(id, p.by, p.message, p.urgent, p.images, collaborator);
            else
                company.events.emit(Emit(type: "conversation.opened", entity: company.refer(id), actor: p.by, notify: others, tags: p.tags,
                    urgent: p.urgent, summary: "@" ~ opener.handle ~ " opened " ~ p.kind ~ " " ~ conv ~ ` "` ~ title ~ `" with you`
                        ~ (p.agenda.length ? " — agenda: " ~ excerpt(p.agenda, 300) : "")));
            return id;
        });
    }

    /// Make a conversation with its members and tags, saying nothing to anyone yet.
    package ConversationId create(StaffId by, string title, string agenda, ConversationKind kind, const StaffId[] members, const string[] tags)
    {
        auto id = ConversationId(db.insert("INSERT INTO conversations (title,agenda,kind,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)",
            title, agenda, kind, by, now(), now()));
        foreach (m; members) enter(id, m);
        company.tags.set(company.refer(id), tags);
        reindex(id);
        return id;
    }

    /// An image posted with a message, and where its file lies.
    static struct Attached
    {
        AttachmentId id;
        MessageId message_id;
        string path, mime;
        long bytes;
        StaffId created_by;
        string created_at;
        ConversationId conversation_id;
        string author; /// "@handle"
        string file;
    }

    Attached attachment(AttachmentId id)
    {
        import std.file : exists;
        import std.path : buildNormalizedPath, buildPath, dirName;

        auto found = db.one!Attached("SELECT a.*, m.conversation_id, '@'||s.handle AS author, '' AS file FROM attachments a JOIN messages m ON m.id=a.message_id
            JOIN staff s ON s.id=a.created_by WHERE a.id=?", id);
        const name = "A-" ~ id.to!string;
        if (found.isNull) fail("No such attachment: " ~ name);
        auto a = found.get;
        a.file = buildNormalizedPath(buildPath(company.context.home, a.path));
        if (a.file.dirName != company.context.attachmentsDir.buildNormalizedPath) fail(name ~ " has a bad path on record.");
        if (!a.file.exists) fail("The file for " ~ name ~ " is missing.");
        return a;
    }

    /// Validate the images of one message: count, size, and type by content. Returns each one's type.
    ImageType[] checkImages(const ImageFile[] images)
    {
        if (images.length > IMAGES_PER_MESSAGE)
            fail("At most " ~ IMAGES_PER_MESSAGE.to!string ~ " images per message (got " ~ images.length.to!string ~ ").");
        ImageType[] types;
        foreach (img; images)
        {
            auto name = img.name.length ? img.name : "An image";
            if (img.bytes.length > IMAGE_MAX_BYTES) fail(format("%s is %.1f MB; the limit is 5 MB per image.", name, img.bytes.length / 1_048_576.0));
            if (!img.bytes.length) fail(name ~ " is empty.");
            auto type = sniffImage(img.bytes);
            if (type.isNull) fail(name ~ " is not a PNG, JPEG, GIF or WebP image.");
            types ~= type.get;
        }
        return types;
    }

    /**
     * Post a message, with images if any. Returns the message ID.
     *
     * An agent cannot drop into a conversation it is not in; humans join anything by posting. An agent mentioned in a
     * conversation it is not in may answer: one post per mention, as a guest who does not join.
     *
     * Files are not part of the transaction, so each image is written under a temporary name first and renamed to its
     * final name inside the transaction, after its row is inserted and before the commit. If anything fails, the rows
     * roll back and every file of this post is deleted. A crash before the commit leaves files with no row, never a row
     * without its file.
     */
    MessageId post(ConversationId convId, StaffId authorId, string body, bool urgent = false, const ImageFile[] images = null,
        Nullable!StaffId excludeNoticeFor = Nullable!StaffId.init, SessionId session = SessionId.init)
    {
        const peer = company.peerChats.link(convId, authorId);
        if (!peer.isNull)
        {
            if (images.length) fail("Peer chats support text only.");
            return company.peerChats.post(peer.get, authorId, body, urgent, session);
        }
        auto author = company.org.staff(authorId);
        auto conv = "C-" ~ convId.to!string;
        if (author.kind == StaffKind.agent && !isMember(convId, authorId) && !mentionedSince(convId, author))
        {
            auto answered = everMentioned(convId, author);
            // A signal for branching: an outsider that wanted to say more than its one answer.
            if (answered)
                company.events.emit(Emit(type: "mention.refused", entity: company.refer(convId), actor: authorId,
                    summary: "@" ~ author.handle ~ " tried to post again in " ~ conv ~ " after answering its mention: " ~ excerpt(body, 200)));
            fail("You are not in " ~ conv ~ (answered ? ", and you have already answered the mention there" : "")
                ~ ". To reach someone, open a chat with just the people you need (conv_open), or ask a member to invite you if you genuinely belong in this one.");
        }
        checkBurst(convId, author);
        auto types = checkImages(images);
        string[] temporary, placed;
        scope (exit)
            foreach (path; temporary)
                if (path.exists) remove(path);
        scope (failure) // the rows were rolled back: their files go too
            foreach (path; placed)
                if (path.exists) remove(path);
        if (images.length) mkdirRecurse(company.context.attachmentsDir);
        PostedImage[] rows;
        foreach (i, img; images)
        {
            temporary ~= buildPath(company.context.attachmentsDir, format(".%016x.tmp", uniform!ulong));
            write(temporary[$ - 1], img.bytes);
            rows ~= PostedImage(types[i].mime, types[i].ext, img.name, img.bytes.length);
        }
        return postRows(convId, authorId, body, urgent, rows, (size_t i, string rel) {
            auto path = buildPath(company.context.home, rel);
            rename(temporary[i], path);
            placed ~= path;
        }, excludeNoticeFor);
    }

    /**
     * The circuit breaker: agents answering each other wake each other every time. Past AGENT_BURST agent messages
     * in a conversation within AGENT_BURST_MINUTES and no human message among them, agents are refused there until
     * a human posts or the window passes. Someone writing from another company counts as what they are.
     */
    package void checkBurst(ConversationId convId, const Staff author)
    {
        if (author.kind != StaffKind.agent) return;
        auto lastHuman = db.get("SELECT MAX(x.id) AS id FROM messages x LEFT JOIN staff s ON s.id=x.author_id WHERE x.conversation_id=? AND COALESCE(s.kind,x.remote_kind)='human'", convId)["id"];
        auto burst = db.get(`SELECT COUNT(*) n FROM messages x LEFT JOIN staff s ON s.id=x.author_id WHERE x.conversation_id=? AND COALESCE(s.kind,x.remote_kind)='agent'
            AND x.created_at>strftime('%Y-%m-%dT%H:%M:%fZ','now',?) AND x.id>?`,
            convId, "-" ~ AGENT_BURST_MINUTES.to!string ~ " minutes", lastHuman.type == Json.Type.int_ ? lastHuman.get!long : 0)["n"].get!long;
        if (burst >= AGENT_BURST)
            fail("C-" ~ convId.to!string ~ " has had " ~ burst.to!string ~ " agent messages in " ~ AGENT_BURST_MINUTES.to!string
                ~ " minutes with no human in between, so agents are paused there. Put the outcome or the open question on the ticket, or ask a human (ask_decision) if you are stuck. Do not move the discussion to another chat.");
    }

    /// Make a new message findable and its conversation current. A local author has then read up to it.
    package void index(ConversationId convId, MessageId id, Nullable!StaffId author, string body)
    {
        db.run("INSERT INTO messages_fts (rowid, body) VALUES (?,?)", id, body);
        db.run("UPDATE conversations SET updated_at=?, status='open' WHERE id=?", now(), convId); // posting reopens a concluded conversation
        if (!author.isNull) db.run("UPDATE conversation_members SET last_read_id=? WHERE conversation_id=? AND staff_id=?", id, convId, author.get);
    }

    private static struct PostedImage
    {
        string mime, ext, name;
        long bytes;
    }

    private MessageId postRows(ConversationId convId, StaffId authorId, string body, bool urgent, PostedImage[] images,
        scope void delegate(size_t index, string rel) place, Nullable!StaffId excludeNoticeFor)
    {
        return db.tx({
            auto c = get(convId);
            auto author = company.org.staff(authorId);
            auto conv = "C-" ~ convId.to!string;
            if (author.kind == StaffKind.human) enter(convId, authorId); // a human joins by posting; an agent guest answering a mention does not
            auto id = MessageId(db.insert("INSERT INTO messages (conversation_id,author_id,body,created_at) VALUES (?,?,?,?)", convId, authorId, body, now()));
            auto post = conv ~ ":" ~ id.to!string;
            if (images.length)
            {
                // The body carries one marker per image, so every text path (notices, search, transcripts) shows it.
                string[] lines = body.stripRight.length ? [body.stripRight] : null;
                foreach (i, img; images)
                {
                    auto aid = AttachmentId(db.insert("INSERT INTO attachments (message_id,path,mime,bytes,created_by,created_at) VALUES (?,?,?,?,?,?)",
                        id, "", img.mime, img.bytes, authorId, now()));
                    auto rel = "attachments/A-" ~ aid.to!string ~ "." ~ img.ext;
                    db.run("UPDATE attachments SET path=? WHERE id=?", rel, aid);
                    place(i, rel); // the file moves to its final name inside the transaction, before the commit
                    lines ~= "[image A-" ~ aid.to!string ~ ": " ~ markerName(img.name, img.ext) ~ "]";
                }
                body = lines.join("\n");
                db.run("UPDATE messages SET body=? WHERE id=?", body, id);
            }
            index(convId, id, Nullable!StaffId(authorId), body);
            StaffId[] mentioned;
            foreach (m; body.matchAll(ctRegex!`@([a-z0-9][a-z0-9_-]*)`))
            {
                auto row = db.get("SELECT id FROM staff WHERE handle=? AND deleted_at IS NULL", m[1]);
                if (!row.found) continue;
                const named = StaffId(row["id"].get!long);
                if (named != authorId && !mentioned.canFind(named)) mentioned ~= named;
            }
            auto all = members(convId);
            StaffId[] contacted = c.kind == ConversationKind.chat && all.length == 2 ? all.map!(m => m.id).array : null;
            if (author.kind == StaffKind.human || company.org.canManage(author))
                foreach (sid; mentioned)
                    if (!contacted.canFind(sid)) contacted ~= sid;
            foreach (sid; contacted)
                if (sid != authorId) company.workers.revive(company.org.staff(sid), "a message in " ~ post, TicketId.init, [convId], true, post);
            // Members (and humans, who join by posting) hear the message as usual; an agent mentioned from outside gets it with its own context window.
            auto guests = mentioned.filter!(x => !isMember(convId, x) && company.org.staff(x).kind == StaffKind.agent).array;
            // A question in an open request's side-chat may change what is being asked, so its asker hears it with what to do next.
            Nullable!Request req;
            if (c.kind == ConversationKind.decision && excludeNoticeFor.isNull) req = company.requests.openIn(convId);
            if (!req.isNull && req.get.asker_id == authorId) req.nullify;
            company.events.emit(Emit(type: "message.posted", entity: company.refer(convId), actor: authorId, urgent: urgent,
                tags: company.tags.of(company.refer(convId)), excludeNoticeFor: req.isNull ? excludeNoticeFor : Nullable!StaffId(req.get.asker_id),
                notify: messageAudience(convId, authorId, id) ~ mentioned.filter!(x => !guests.canFind(x)).array,
                summary: "@" ~ author.handle ~ " in " ~ post ~ ` "` ~ c.title ~ `": ` ~ excerpt(body, 700)));
            if (!req.isNull)
            {
                const card = req.get.name;
                company.events.emit(Emit(type: req.get.kind ~ ".discussed", entity: company.refer(req.get.id),
                    actor: authorId, urgent: true, notify: [req.get.asker_id], explicitOnly: true,
                    summary: "@" ~ author.handle ~ " in " ~ conv ~ " about your " ~ card ~ ": " ~ excerpt(body, 700)
                        ~ "\nIf this changes what you are asking, revise the card with decision_revise (" ~ card ~ ", expected_card "
                        ~ company.requests.cardToken(req.get) ~ ", a note saying what changed); otherwise reply in " ~ conv ~ " that it stands."));
            }
            if (guests.length)
                company.events.emit(Emit(type: "message.mentioned", entity: company.refer(convId), actor: authorId, urgent: urgent, notify: guests,
                    summary: mentionBrief(convId, c.title, authorId, id, body)));
            return id;
        });
    }

    /// Add people to a conversation. Returns the handles of those who were not already in it.
    string[] invite(ConversationId convId, StaffId by, const string[] handles)
    {
        auto c = get(convId);
        auto conv = "C-" ~ convId.to!string;
        auto added = handles.map!(handle => company.org.staff(handle)).filter!(s => !isMember(convId, s.id)).array;
        if (company.org.staff(by).kind == StaffKind.agent && members(convId).length + added.length > MAX_AGENT_CHAT)
            fail(conv ~ " would have more than " ~ MAX_AGENT_CHAT.to!string
                ~ " members. An agent cannot grow a chat past that; open a chat with just the people who must act, or ask a human.");
        foreach (s; added) enter(convId, s.id);
        if (added.length)
            company.events.emit(Emit(type: "conversation.invited", entity: company.refer(convId), actor: by, notify: added.map!(s => s.id).array,
                summary: "@" ~ company.org.staff(by).handle ~ " invited you to " ~ conv ~ ` "` ~ c.title ~ `". Catch up with conv_read ` ~ conv
                    ~ " and a limit of as many recent messages as you need."));
        return added.map!(s => "@" ~ s.handle).array;
    }

    /// Edit a conversation's title, agenda or tags so it stays discoverable. A null leaves that part as it is.
    void edit(ConversationId convId, Nullable!string title = Nullable!string.init, Nullable!string agenda = Nullable!string.init,
        Nullable!(string[]) tags = Nullable!(string[]).init)
    {
        auto c = get(convId);
        db.run("UPDATE conversations SET title=?, agenda=? WHERE id=?", title.get(c.title), agenda.get(c.agenda), convId);
        if (!tags.isNull) company.tags.set(company.refer(convId), tags.get);
        reindex(convId);
    }

    // ── reading ──

    private enum messageColumns = "SELECT m.id, COALESCE(m.remote_author,'@'||s.handle) AS author, m.created_at AS at, m.body FROM messages m LEFT JOIN staff s ON s.id=m.author_id WHERE m.conversation_id=? AND ";

    /**
     * Read part of a transcript with the conversation's header: the latest messages, a page before or after a
     * message, or a window around one. A page moves the reader's read mark forward; a window does not, since a
     * jump to one message can skip unread history before it. A limit of 0 reads only the header.
     */
    Transcript view(ConversationId convId, StaffId readerId, ReadOptions opts = ReadOptions.init)
    {
        if (!opts.around_id.isNull) return viewAround(convId, readerId, opts);
        if (!opts.before.isNull || !opts.after.isNull) fail("before and after counts need around_id (a message ID).");
        // Every bound is checked here, so SQLite is never handed a negative, and so unbounded, LIMIT.
        const limit = pageCount(opts.limit, "limit", 40, 200);
        if (!opts.before_id.isNull && (!isSafeInteger(opts.before_id.get.value) || opts.before_id.get.value < 1)) fail("before_id must be a message ID (a positive whole number).");
        if (!opts.after_id.isNull && (!isSafeInteger(opts.after_id.get.value) || opts.after_id.get.value < 1)) fail("after_id must be a message ID (a positive whole number).");
        auto result = header(get(convId, readerId));
        const forward = !opts.after_id.isNull;
        notePagedBack(convId, readerId, opts.trackRead, opts.before_id.isNull ? "read further back" : "read further back (before " ~ opts.before_id.get.to!string ~ ")");
        result.messages = db.list!Message(messageColumns ~ "m.id>? AND m.id<? ORDER BY m.id " ~ (forward ? "ASC" : "DESC") ~ " LIMIT ?",
            convId, opts.after_id.get(MessageId.init), opts.before_id.get(MessageId(long.max)), limit);
        if (!forward) result.messages.reverse();
        if (opts.trackRead && result.messages.length)
            db.run("UPDATE conversation_members SET last_read_id=MAX(last_read_id,?) WHERE conversation_id=? AND staff_id=?", result.messages[$ - 1].id, convId, readerId);
        return result;
    }

    /// A transcript count: the fallback when absent, else a whole number from 0 to `max`.
    static long pageCount(Nullable!long value, string name, long fallback, long max)
    {
        if (value.isNull) return fallback;
        if (value.get < 0 || value.get > max) fail(name ~ " must be a whole number from 0 to " ~ max.to!string ~ ".");
        return value.get;
    }

    // The target message with at most `before` older and `after` newer messages of the same conversation, oldest first.
    private Transcript viewAround(ConversationId convId, StaffId readerId, ReadOptions opts)
    {
        if (!opts.after_id.isNull || !opts.before_id.isNull || (!opts.limit.isNull && (!opts.before.isNull || !opts.after.isNull)))
            fail("around_id reads a window by itself; give before and after counts, or else a limit, and no before_id or after_id.");
        const aroundId = opts.around_id.get;
        if (!isSafeInteger(aroundId.value) || aroundId.value < 1) fail("around_id must be a message ID (a positive whole number).");
        // So many messages of a post: it, and those before it.
        const most = pageCount(opts.limit, "limit", 0, 200);
        const before = most ? most - 1 : pageCount(opts.before, "before", AROUND_DEFAULT, AROUND_MAX), after = pageCount(opts.after, "after", AROUND_DEFAULT, AROUND_MAX);
        auto result = header(get(convId, readerId));
        // The target must belong to the conversation; otherwise nothing of the transcript is given.
        if (!db.get("SELECT 1 FROM messages WHERE id=? AND conversation_id=?", aroundId, convId).found)
            fail("Message " ~ aroundId.to!string ~ " is not in C-" ~ convId.to!string
                ~ `. Check the conversation and message ID (conv_read returns "id"; search returns "message_id").`);
        if (!opts.limit.isNull && !most) return result;
        notePagedBack(convId, readerId, opts.trackRead, "read around message " ~ aroundId.to!string);
        // One extra row each side tells whether more exists, without counting the whole transcript.
        auto older = db.list!Message(messageColumns ~ "m.id<? ORDER BY m.id DESC LIMIT ?", convId, aroundId, before + 1);
        auto rest = db.list!Message(messageColumns ~ "m.id>=? ORDER BY m.id ASC LIMIT ?", convId, aroundId, after + 2);
        const moreBefore = older.length > before, moreAfter = rest.length > after + 1;
        if (moreBefore) older = older[0 .. before];
        if (moreAfter) rest = rest[0 .. after + 1];
        older.reverse();
        result.messages = older ~ rest;
        result.window = Window(aroundId, before, after, moreBefore, moreAfter);
        return result;
    }

    // An agent mentioned here from outside is given a short context window. Its reading further is recorded, as a sign the window was too short.
    private void notePagedBack(ConversationId convId, StaffId readerId, bool trackRead, string how)
    {
        const reader = company.org.staff(readerId);
        if (trackRead && reader.kind == StaffKind.agent && !isMember(convId, readerId) && everMentioned(convId, reader))
            company.events.emit(Emit(type: "mention.paged", entity: company.refer(convId), actor: readerId,
                summary: "@" ~ reader.handle ~ ", mentioned in C-" ~ convId.to!string ~ " from outside, " ~ how));
    }

    private Transcript header(const Conversation c)
    {
        auto result = Transcript("C-" ~ c.id.to!string, c.title, c.kind, c.status, c.agenda.length ? Nullable!string(c.agenda) : Nullable!string.init, c.summary,
            company.tags.of(company.refer(c.id)), null, company.links.of(company.refer(c.id)),
            db.get("SELECT COUNT(*) n FROM messages WHERE conversation_id=?", c.id)["n"].get!long);
        result.members = membership(c.id, result.cross_company, result.delivery);
        company.peerChats.state(c.id, result.sending, result.refused, result.waiting, result.certain);
        return result;
    }

    /// Who is in a conversation as an index or header shows it. A chat with another company says so, and how far its newest message has got.
    string[] membership(ConversationId id, out Nullable!bool crossCompany, out Nullable!PeerDelivery delivery)
    {
        const peer = company.peerChats.link(id);
        if (peer.isNull) return memberHandles(id);
        crossCompany = true;
        delivery = company.peerChats.delivery(id);
        return company.peerChats.members(peer.get);
    }

    // ── the index ──

    private static struct IndexRow
    {
        ConversationId id;
        string title;
        ConversationKind kind;
        ConversationStatus status;
        string updated_at;
        Nullable!string summary;
        long messages;
    }

    private enum indexColumns = "SELECT c.id, c.title, c.kind, c.status, c.updated_at, c.summary, (SELECT COUNT(*) FROM messages WHERE conversation_id=c.id) AS messages FROM conversations c WHERE ";

    private ConversationLine line(IndexRow r)
    {
        auto result = ConversationLine("C-" ~ r.id.to!string, r.title, r.kind, r.status, r.updated_at, r.summary, r.messages, company.tags.of(company.refer(r.id)));
        result.members = membership(r.id, result.cross_company, result.delivery);
        return result;
    }

    /// Conversations by member, kind, status or tags, most recently active first.
    ConversationLine[] list(ConversationFilter opts = ConversationFilter.init)
    {
        string[] where = [VISIBLE];
        P[] params = [reader(opts.reader ? opts.reader : opts.member)];
        if (opts.member)
        {
            where ~= "EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)";
            params ~= P(opts.member);
        }
        if (!opts.kind.isNull)
        {
            where ~= "c.kind=?";
            params ~= P(opts.kind.get);
        }
        if (!opts.status.isNull)
        {
            where ~= "c.status=?";
            params ~= P(opts.status.get);
        }
        if (opts.tags.length) where ~= "c.id IN " ~ company.tags.taggedIds(Entity.conversation, opts.tags);
        return db.list!IndexRow(indexColumns ~ where.join(" AND ") ~ " ORDER BY c.updated_at DESC LIMIT ?", params, opts.limit).map!(r => line(r)).array;
    }

    /**
     * One page of the conversation index, most recently active first: the caller's own conversations, or anyone's
     * found by a search. The search matches titles, agendas, summaries, tags, message text, members' handles and
     * names, and a reference such as "C-12". Pages are current reads, not a snapshot: activity between two pages
     * can move a conversation across the boundary.
     */
    IndexPage page(ConversationPage opts = ConversationPage.init)
    {
        const query = opts.query.strip, mine = opts.mode == IndexMode.mine;
        if (mine && !opts.member) fail("Mine requires a bound caller");
        if (query.jsLength > 200) fail("Conversation search is limited to 200 characters");
        if (opts.limit < 1 || opts.limit > 100) fail("Page size must be 1–100");
        const q = ftsQuery(query);
        if (!mine && !q.length) return IndexPage(null, Nullable!string.init, false, true);
        string[] where = [VISIBLE];
        P[] params = [reader(opts.member)];
        if (mine)
        {
            where ~= "EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)";
            params ~= P(opts.member);
        }
        if (!opts.status.isNull)
        {
            where ~= "c.status=?";
            params ~= P(opts.status.get);
        }
        if (q.length)
        {
            where ~= `(c.id IN (SELECT rowid FROM conv_fts WHERE conv_fts MATCH ?)
                OR c.id IN (SELECT m.conversation_id FROM messages_fts JOIN messages m ON m.id=messages_fts.rowid WHERE messages_fts MATCH ?)
                OR c.id IN (SELECT cm.conversation_id FROM conversation_members cm JOIN staff s ON s.id=cm.staff_id WHERE instr(lower(s.handle),?)>0 OR instr(lower(s.name),?)>0)
                OR 'c-'||c.id=?)`;
            const lower = query.toLower, person = lower.length && lower[0] == '@' ? lower[1 .. $] : lower;
            params ~= [P(q), P(q), P(person), P(person), P(lower)];
        }
        // A cursor carries the query it belongs to, so one reused with another query is refused rather than silently losing results.
        const bound = jsStringify(Json([Json(cast(string) opts.mode), mine ? opts.member.toJson : Json(null), Json(query),
            Json(opts.status.isNull ? "" : cast(string) opts.status.get)]));
        if (opts.cursor.length)
        {
            if (opts.cursor.length > 2000) fail("Invalid conversation cursor");
            Json cursor;
            try cursor = parseJsonString(cast(string) fromBase64Url(opts.cursor.stripRight("=")));
            catch (Exception) fail("Invalid conversation cursor");
            if (cursor.type != Json.Type.object || cursor["scope"] != bound || cursor["at"].type != Json.Type.string
                || cursor["at"].get!string.matchFirst(ctRegex!`^\d{4}-\d\d-\d\dT`).empty || cursor["id"].type != Json.Type.int_
                || !isSafeInteger(cursor["id"].get!long) || cursor["id"].get!long < 1) fail("Invalid conversation cursor");
            where ~= "(c.updated_at < ? OR (c.updated_at = ? AND c.id < ?))";
            params ~= [P(cursor["at"]), P(cursor["at"]), P(cursor["id"])];
        }
        auto rows = db.list!IndexRow(indexColumns ~ where.join(" AND ") ~ " ORDER BY c.updated_at DESC,c.id DESC LIMIT ?", params, opts.limit + 1);
        IndexPage result;
        result.hasMore = rows.length > opts.limit;
        if (result.hasMore)
        {
            rows = rows[0 .. opts.limit];
            result.nextCursor = Base64URLNoPadding.encode(cast(const(ubyte)[])(`{"scope":` ~ jsQuote(bound) ~ `,"at":` ~ jsQuote(rows[$ - 1].updated_at)
                ~ `,"id":` ~ rows[$ - 1].id.to!string ~ "}")).idup;
        }
        result.rows = rows.map!(r => line(r)).array;
        return result;
    }

    /// Close a conversation with its outcome. Posting again reopens it.
    void conclude(ConversationId convId, StaffId by, string summary)
    {
        auto c = get(convId);
        db.run("UPDATE conversations SET status='concluded', summary=?, updated_at=? WHERE id=?", summary, now(), convId);
        reindex(convId);
        company.events.emit(Emit(type: "conversation.concluded", entity: company.refer(convId), actor: by, notify: members(convId).map!(m => m.id).array,
            tags: company.tags.of(company.refer(convId)), summary: "C-" ~ convId.to!string ~ ` "` ~ c.title ~ `" concluded by @` ~ company.org.staff(by).handle
                ~ ". Outcome: " ~ excerpt(summary, 500)));
    }

    /// A conversation as one reader may see it. Another person's cross-company chat does not exist for them, nor for a caller who names no reader.
    Conversation get(ConversationId id, StaffId asReader = StaffId.init)
    {
        auto c = db.one!Conversation("SELECT c.* FROM conversations c WHERE c.id=? AND " ~ VISIBLE, id, reader(asReader));
        return c.isNull ? fail("No such conversation: C-" ~ id.to!string) : c.get;
    }

    /// Refresh a conversation's row in the full-text index.
    package void reindex(ConversationId convId)
    {
        auto c = db.one!Conversation("SELECT * FROM conversations WHERE id=?", convId);
        if (c.isNull) return;
        db.run("DELETE FROM conv_fts WHERE rowid=?", convId);
        db.run("INSERT INTO conv_fts (rowid,title,agenda,summary,tags) VALUES (?,?,?,?,?)", convId, c.get.title, c.get.agenda,
            c.get.summary.isNull ? "" : c.get.summary.get, company.tags.of(company.refer(convId)).join(" "));
    }
}

unittest
{
    import std.algorithm : canFind, map;
    import std.array : array;
    import std.conv : to;
    import std.exception : collectExceptionMsg;
    import std.string : startsWith;
    import std.typecons : Nullable;


    import headcount.db : now;
    import headcount.company : Company, testCompany, testPosition;
    import headcount.company.org : Hire;

    auto company = testCompany();
    scope (exit) company.db.close();
    auto director = company.testPosition("director", "Director", PositionId.init, "standing", true);
    auto manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human, position: "director")).id;
    auto ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    auto bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent)).id;
    auto cy = company.org.hire(Hire(handle: "cy", kind: StaffKind.agent)).id;
    auto dee = company.org.hire(Hire(handle: "dee", kind: StaffKind.agent)).id;

    /// The staff told of the latest event of a type.
    StaffId[] told(string type)
    {
        return company.db.all("SELECT staff_id FROM notices WHERE event_id=(SELECT MAX(id) FROM events WHERE type=?) ORDER BY id", type)
            .map!(r => StaffId(r["staff_id"].get!long)).array;
    }

    string lastSummary(string type)
    {
        return company.db.get("SELECT summary FROM events WHERE type=? ORDER BY id DESC LIMIT 1", type)["summary"].get!string;
    }

    // A chat of two is named after its people; its opening message reaches the other one.
    auto pair = company.conversations.start(OpenConversation(by: ada, members: ["bob", "@ada", "bob"], message: "hello  there", tags: ["Port"], about: ["C-1"]));
    assert(company.conversations.get(pair).title == "@ada ↔ @bob" && company.conversations.members(pair).map!(m => m.id).array == [ada, bob]);
    assert(told("message.posted") == [bob] && lastSummary("message.posted") == `@ada in C-1:1 "@ada ↔ @bob": hello there`);
    assert(company.db.get("SELECT rowid FROM conv_fts WHERE conv_fts MATCH 'tags:port'")["rowid"] == pair.value);
    assert(company.db.get("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'hello'")["rowid"] == 1);
    assert(collectExceptionMsg(company.conversations.start(OpenConversation(by: ada, members: ["ada"]))) == "A conversation needs at least one other member");
    assert(collectExceptionMsg(company.conversations.start(OpenConversation(by: ada, members: ["bob", "cy", "dee", "manu", "nobody"]))) == "No such staff member: nobody");

    // Without a message the others hear that it was opened. An agent cannot open or grow a chat past five people.
    auto group = company.conversations.start(OpenConversation(by: manu, title: " Port plan ", agenda: "what next", members: ["ada", "bob"]));
    assert(told("conversation.opened") == [ada, bob]);
    assert(lastSummary("conversation.opened") == `@manu opened chat C-2 "Port plan" with you — agenda: what next`);
    auto eve = company.org.hire(Hire(handle: "eve", kind: StaffKind.agent)).id;
    assert(collectExceptionMsg(company.conversations.start(OpenConversation(by: ada, members: ["bob", "cy", "dee", "eve", "manu"]))).startsWith("An agent can open a chat of at most 5 people."));
    assert(company.conversations.invite(group, ada, ["cy", "bob"]) == ["@cy"] && told("conversation.invited") == [cy]);
    assert(collectExceptionMsg(company.conversations.invite(group, ada, ["dee", "eve"])).startsWith("C-2 would have more than 5 members."));

    // In a group an agent's message reaches the humans and the author it answers; a human's reaches everyone.
    auto first = company.conversations.post(group, manu, "kick off");
    assert(told("message.posted") == [ada, bob, cy]);
    company.conversations.post(group, bob, "on it");
    assert(told("message.posted") == [manu]);
    company.conversations.post(group, ada, "me too");
    assert(told("message.posted") == [manu, bob]);
    auto unread = company.conversations.unread(cy);
    assert(unread.length == 1 && unread[0].id == group && unread[0].unread == 3 && company.conversations.unread(ada).length == 0);

    // An agent outside the conversation is refused; mentioned, it gets the context and one answer as a guest.
    assert(collectExceptionMsg(company.conversations.post(group, dee, "hi")).startsWith("You are not in C-2. To reach someone"));
    auto mention = company.conversations.post(group, manu, "@dee and @bob, thoughts?");
    assert(told("message.posted") == [ada, bob, cy] && told("message.mentioned") == [dee]);
    auto brief = lastSummary("message.mentioned");
    assert(brief.startsWith("@manu mentioned you in C-2:" ~ mention.to!string ~ ` "Port plan", a conversation you are not in.` ~ "\nThe 3 messages before it:\n  @manu: kick off\n"));
    assert(brief.canFind("\n→ @manu: @dee and @bob, thoughts?\nYou may answer once with conv_post in C-2; you do not join it.") && !brief.canFind("not shown"));
    auto before = company.db.get("SELECT COUNT(*) n FROM events WHERE type='mention.paged'")["n"].get!long;
    company.conversations.view(group, dee, ReadOptions(limit: Nullable!long(1)));
    assert(company.db.get("SELECT COUNT(*) n FROM events WHERE type='mention.paged'")["n"] == before + 1);
    company.conversations.post(group, dee, "my answer");
    assert(!company.conversations.isMember(group, dee) && told("message.posted") == [manu]);
    assert(collectExceptionMsg(company.conversations.post(group, dee, "and another thing")).startsWith("You are not in C-2, and you have already answered the mention there."));
    assert(lastSummary("mention.refused") == "@dee tried to post again in C-2 after answering its mention: and another thing");
    // A handle that only starts with the mentioned one is not a mention of it.
    company.conversations.post(group, manu, "ask @deedee");
    assert(collectExceptionMsg(company.conversations.post(group, dee, "x")).startsWith("You are not in C-2, and"));

    // A plain agent's mention of an outsider is recorded but only a human or manager's contact revives; a human joins by posting.
    auto side = company.conversations.start(OpenConversation(by: ada, members: ["bob"], message: "x"));
    company.conversations.post(side, manu, "joining");
    assert(company.conversations.isMember(side, manu));

    // Past the burst limit with no human in between, agents are paused until a human posts.
    auto loop = company.conversations.start(OpenConversation(by: ada, members: ["bob"]));
    foreach (i; 0 .. 12) company.conversations.post(loop, i % 2 ? ada : bob, "ping");
    assert(collectExceptionMsg(company.conversations.post(loop, ada, "ping")).startsWith("C-4 has had 12 agent messages in 10 minutes with no human in between"));
    company.conversations.post(loop, manu, "carry on");
    company.conversations.post(loop, ada, "ping");

    // Reading: the latest page oldest first, paging both ways, and the reader's place moves forward only.
    auto page = company.conversations.view(group, cy, ReadOptions(limit: Nullable!long(2)));
    assert(page.id == "C-2" && page.title == "Port plan" && page.agenda.get == "what next" && page.summary.isNull);
    assert(page.members.length == 4 && page.members[0] == "@manu" && page.total_messages == 6);
    assert(page.messages.length == 2 && page.messages[1].body == "ask @deedee" && page.messages[1].author == "@manu");
    assert(company.conversations.unread(cy).length == 0);
    auto older = company.conversations.view(group, cy, ReadOptions(before_id: Nullable!MessageId(page.messages[0].id), limit: Nullable!long(2)));
    assert(older.messages.length == 2 && older.messages[1].body == "@dee and @bob, thoughts?");
    assert(company.conversations.unread(cy).length == 0); // an older page does not move the place back
    auto newer = company.conversations.view(group, cy, ReadOptions(after_id: Nullable!MessageId(first), limit: Nullable!long(1)));
    assert(newer.messages.length == 1 && newer.messages[0].body == "on it");
    assert(company.conversations.view(group, cy, ReadOptions(limit: Nullable!long(0))).messages.length == 0);
    assert(collectExceptionMsg(company.conversations.view(group, cy, ReadOptions(limit: Nullable!long(201)))) == "limit must be a whole number from 0 to 200.");
    assert(collectExceptionMsg(company.conversations.view(group, cy, ReadOptions(limit: Nullable!long(-1)))) == "limit must be a whole number from 0 to 200.");
    assert(collectExceptionMsg(company.conversations.view(group, cy, ReadOptions(before_id: Nullable!MessageId(MessageId(0))))) == "before_id must be a message ID (a positive whole number).");
    assert(collectExceptionMsg(company.conversations.view(group, cy, ReadOptions(before: Nullable!long(1)))) == "before and after counts need around_id (a message ID).");

    // A window around one post says whether more exists either side, and never moves the reader's place.
    auto window = company.conversations.view(group, ada, ReadOptions(around_id: Nullable!MessageId(mention), before: Nullable!long(1), after: Nullable!long(1)));
    assert(window.messages.length == 3 && window.messages[1].id == mention && window.messages[0].body == "me too");
    assert(window.window.get.more_before && window.window.get.more_after && window.window.get.before == 1);
    auto alone = company.conversations.view(group, ada, ReadOptions(around_id: Nullable!MessageId(first)));
    assert(alone.messages.length == 1 && !alone.window.get.more_before && alone.window.get.more_after);
    assert(collectExceptionMsg(company.conversations.view(pair, ada, ReadOptions(around_id: Nullable!MessageId(mention)))).startsWith("Message " ~ mention.to!string ~ " is not in C-1."));
    assert(collectExceptionMsg(company.conversations.view(group, ada, ReadOptions(around_id: Nullable!MessageId(mention), limit: Nullable!long(1), before: Nullable!long(1)))).startsWith("around_id reads a window by itself"));
    assert(collectExceptionMsg(company.conversations.view(group, ada, ReadOptions(around_id: Nullable!MessageId(mention), after: Nullable!long(101)))) == "after must be a whole number from 0 to 100.");

    // Editing keeps the index current; concluding records the outcome and posting reopens.
    company.conversations.edit(group, Nullable!string("D port plan"), Nullable!string.init, Nullable!(string[])(["dlang"]));
    assert(company.conversations.get(group).title == "D port plan" && company.conversations.get(group).agenda == "what next" && company.tags.of(company.refer(group)) == ["dlang"]);
    assert(company.db.get("SELECT rowid FROM conv_fts WHERE conv_fts MATCH 'tags:dlang'")["rowid"] == group.value);
    company.conversations.conclude(group, manu, "ship it");
    assert(company.conversations.get(group).status == ConversationStatus.concluded && told("conversation.concluded") == [ada, bob, cy]);
    assert(lastSummary("conversation.concluded") == `C-2 "D port plan" concluded by @manu. Outcome: ship it`);
    assert(company.conversations.list(ConversationFilter(status: Nullable!ConversationStatus(ConversationStatus.concluded))).length == 1);
    company.conversations.post(group, manu, "one more thing");
    assert(company.conversations.get(group).status == ConversationStatus.open);

    // Listing by member, kind, status and tags.
    auto mine = company.conversations.list(ConversationFilter(member: cy));
    assert(mine.length == 1 && mine[0].id == "C-2" && mine[0].messages == 7 && mine[0].tags[0] == "dlang" && mine[0].members.length == 4);
    assert(company.conversations.list(ConversationFilter(tags: ["port"])).length == 1 && company.conversations.list(ConversationFilter(kind: Nullable!ConversationKind(ConversationKind.decision))).length == 0);
    assert(company.conversations.list(ConversationFilter(limit: 2)).length == 2);

    // The paged index: mine needs a caller, discover needs a search, and a cursor only continues its own query.
    assert(collectExceptionMsg(company.conversations.page(ConversationPage())) == "Mine requires a bound caller");
    assert(collectExceptionMsg(company.conversations.page(ConversationPage(member: ada, limit: 101))) == "Page size must be 1–100");
    assert(company.conversations.page(ConversationPage(mode: IndexMode.discover)).searchRequired);
    // The latest first. The rest are given times of their own, for they were all made within a millisecond or so.
    company.db.run("UPDATE conversations SET updated_at='2026-01-01T00:00:0' || id || '.000Z' WHERE id<>?", group);
    auto p1 = company.conversations.page(ConversationPage(member: ada, limit: 2));
    assert(p1.rows.length == 2 && p1.hasMore && p1.rows[0].id == "C-2" && p1.rows[1].id == "C-4");
    auto p2 = company.conversations.page(ConversationPage(member: ada, limit: 2, cursor: p1.nextCursor.get));
    assert(p2.rows.length == 2 && p2.hasMore == false && p2.nextCursor.isNull && p2.rows[1].id == "C-1");
    assert(collectExceptionMsg(company.conversations.page(ConversationPage(member: bob, limit: 2, cursor: p1.nextCursor.get))) == "Invalid conversation cursor");
    assert(collectExceptionMsg(company.conversations.page(ConversationPage(member: ada, cursor: "!!"))) == "Invalid conversation cursor");
    // One of a length no cursor has is refused like any other that was not issued here, padded or not.
    const issued = p1.nextCursor.get;
    foreach (bad; ["x", "x=", "abcde", issued[0 .. (issued.length - 1) / 4 * 4 + 1], issued[0 .. $ - 4]])
        assert(collectExceptionMsg(company.conversations.page(ConversationPage(member: ada, limit: 2, cursor: bad))) == "Invalid conversation cursor", bad);
    assert(company.conversations.page(ConversationPage(member: ada, limit: 2, cursor: issued ~ "=")).rows[1].id == "C-1");
    // The cursor is the Node backend's: base64url of {"scope","at","id"} with the scope as a JSON string.
    import std.base64 : Base64URLNoPadding;
    assert((cast(string) Base64URLNoPadding.decode(p1.nextCursor.get)).startsWith(`{"scope":"[\"mine\",` ~ ada.to!string ~ `,\"\",\"\"]","at":"20`));
    auto byText = company.conversations.page(ConversationPage(mode: IndexMode.discover, query: "thoughts"));
    assert(byText.rows.length == 1 && byText.rows[0].id == "C-2");
    assert(company.conversations.page(ConversationPage(mode: IndexMode.discover, query: "@cy")).rows.length == 1);
    assert(company.conversations.page(ConversationPage(mode: IndexMode.discover, query: "C-3")).rows[0].id == "C-3");
    assert(company.conversations.page(ConversationPage(member: ada, query: "kick", status: Nullable!ConversationStatus(ConversationStatus.concluded))).rows.length == 0);

    // A question in an open request's side-chat tells its asker what to do next.
    auto chat = company.conversations.start(OpenConversation(by: ada, members: ["manu"], kind: ConversationKind.decision, title: "D-1"));
    company.db.insert(`INSERT INTO requests (asker_id,to_id,situation,question,options,conversation_id,created_at) VALUES (?,?,'s','q?','["a","b"]',?,?)`, ada, manu, chat, now());
    company.conversations.post(chat, manu, "which a?");
    assert(told("message.posted").length == 0 && told("decision.discussed") == [ada]);
    assert(lastSummary("decision.discussed").canFind("revise the card with decision_revise (D-1, expected_card "));

    // Collaboration: one alert per key; a retry returns the first conversation, a changed intent is refused.
    auto ask = OpenConversation(by: ada, members: ["manu"], title: "Pair on the port", message: "can we pair?", collaboration_id: Nullable!string("k1"));
    auto collab = company.conversations.start(ask);
    assert(told("collaboration.requested") == [manu] && told("message.posted").length == 0);
    assert(company.conversations.start(ask) == collab);
    ask.message = "something else";
    assert(collectExceptionMsg(company.conversations.start(ask)) == "collaboration_id already used with different intent.");
    ask.collaboration_id = Nullable!string(" ");
    assert(collectExceptionMsg(company.conversations.start(ask)) == "collaboration_id must be nonblank and at most 128 characters.");
    assert(collectExceptionMsg(company.conversations.start(OpenConversation(by: manu, members: ["ada"], title: "t", message: "m", collaboration_id: Nullable!string("k2"))))
        == "A collaboration opening requires an active agent and exactly one active human.");
}

unittest
{
    import std.algorithm : endsWith;
    import std.array : array;
    import std.exception : collectExceptionMsg;
    import std.file : dirEntries, exists, read, rmdirRecurse, SpanMode;
    import std.path : buildPath, dirName;

    import headcount.company.context : CompanyContext;
    import headcount.db : tempDbPath;
    import headcount.company : Company, testCompany;
    import headcount.company.org : Hire;

    // Images by content, and the marker names.
    static immutable ubyte[] png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3];
    assert(sniffImage(png).get.ext == "png" && sniffImage([0xff, 0xd8, 0xff, 0xe0]).get.mime == "image/jpeg");
    assert(sniffImage(cast(const(ubyte)[]) "GIF89a..").get.ext == "gif" && sniffImage(cast(const(ubyte)[]) "RIFF1234WEBPVP8 ").get.ext == "webp");
    assert(sniffImage(cast(const(ubyte)[]) "<svg>").isNull && sniffImage(null).isNull);
    assert(markerName(" a]b\n[c\t.png ", "png") == "a b c .png" && markerName("\n", "jpg") == "image.jpg");

    // A posted image is stored under the company home, recorded, and marked in the message body.
    auto company = testCompany();
    scope (exit) company.db.close();
    auto home = dirName(tempDbPath("images"));
    scope (exit) rmdirRecurse(home);
    company.db.context = new CompanyContext(home);
    auto manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    company.org.hire(Hire(handle: "ada", kind: StaffKind.agent));
    auto conv = company.conversations.start(OpenConversation(by: manu, members: ["ada"], message: "see \n", images: [ImageFile("shot[1].png", png)]));
    assert(company.db.get("SELECT body FROM messages")["body"] == "see\n[image A-1: shot 1 .png]");
    auto row = company.db.get("SELECT * FROM attachments");
    assert(row["path"] == "attachments/A-1.png" && row["mime"] == "image/png" && row["bytes"] == png.length && row["created_by"] == manu.value);
    assert(cast(const(ubyte)[]) read(buildPath(home, "attachments", "A-1.png")) == png);
    company.conversations.post(conv, manu, "", false, [ImageFile("", png)]);
    assert(company.db.get("SELECT body FROM messages WHERE id=2")["body"] == "[image A-2: image.png]");

    // A refused post leaves no file behind.
    assert(collectExceptionMsg(company.conversations.post(conv, manu, "x", false, [ImageFile("a.svg", cast(const(ubyte)[]) "<svg>")])) == "a.svg is not a PNG, JPEG, GIF or WebP image.");
    assert(collectExceptionMsg(company.conversations.post(conv, manu, "x", false, [ImageFile("", null)])) == "An image is empty.");
    assert(collectExceptionMsg(company.conversations.post(conv, manu, "x", false, [ImageFile("", png), ImageFile("", png), ImageFile("", png), ImageFile("", png), ImageFile("", png)]))
        == "At most 4 images per message (got 5).");
    assert(collectExceptionMsg(company.conversations.post(ConversationId(99), manu, "x", false, [ImageFile("", png)])) == "No such conversation: C-99");
    auto files = dirEntries(buildPath(home, "attachments"), SpanMode.shallow).array;
    assert(files.length == 2 && !files[0].name.endsWith(".tmp") && !files[1].name.endsWith(".tmp"));
}

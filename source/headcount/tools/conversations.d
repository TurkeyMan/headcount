/// Tools for conversations: opening, posting, reading, listing and concluding them.
module headcount.tools.conversations;

import std.algorithm : map;
import std.array : array, join;
import std.conv : to;
import std.typecons : Nullable;

import headcount.company.conversations : AROUND_DEFAULT, Escalated, Escalation, AROUND_MAX, ConversationFilter, ConversationLine, IMAGE_MAX_BYTES, ImageFile, IMAGES_PER_MESSAGE, OpenConversation,
    ReadOptions, Transcript;
import headcount.company.peerchats : PeerChats, PeerDelivery;
import headcount.company.types;
import headcount.tools : Caller, doc, optional, Picture, RefArg, tool;

alias thisModule = headcount.tools.conversations;

private enum TAGS = "Relevance tags, lowercase (shared vocabulary across KB, conversations, tickets; see tags_list)";
private enum AT_ONCE = "Skip the short wait in which notices collect. It neither marks the message as important nor interrupts anyone's work.";
private enum IMAGES = "Images to post with the message: png, jpeg, gif or webp, at most 5 MB each and 4 per message. Each needs either data or path. "
    ~ `The message gets a marker "[image A-n: name]" per image; readers open one with attachment_view.`;

/// An image given with a message: its bytes, or where an agent keeps the file.
struct ImageArg
{
    @doc(`File name shown in the marker, e.g. "error.png"`) Nullable!string name;
    @doc("The image as base64 (a data: URL prefix is allowed). For callers that hold the bytes, such as the web UI") Nullable!string data;
    @doc("Agents: path to an image file in your home or a work directory your tickets grant") Nullable!string path;
}

// Turn image arguments into bytes. A path must lie in a folder the caller's session may write to, so that a chat cannot lift any file off the machine.
package ImageFile[] read(ref Caller c, const ImageArg[] images)
{
    import std.base64 : Base64, Base64Exception;
    import std.file : exists, isFile;
    import std.format : format;
    import std.path : baseName;
    import std.regex : ctRegex, matchFirst, replaceAll, replaceFirst;
    import headcount.beneath : openReal;

    if (images.length > IMAGES_PER_MESSAGE) fail("At most " ~ IMAGES_PER_MESSAGE.to!string ~ " images per message (got " ~ images.length.to!string ~ ").");
    ImageFile[] files;
    foreach (i, x; images)
    {
        const data = x.data.get(""), path = x.path.get("");
        const label = x.name.get("").length ? x.name.get : path.length ? path : "image " ~ (i + 1).to!string;
        if ((data.length == 0) == (path.length == 0)) fail(label ~ ": give either data (base64) or path, not both or neither.");
        if (path.length)
        {
            if (!c.session) fail(label ~ ": attaching by path is for agent sessions; send the image as data.");
            const file = c.company.sessions.writablePath(c.session, path);
            if (!file.length) fail(label ~ ": you can only attach files from your home or a work directory your tickets grant.");
            if (!file.exists) fail(label ~ ": no such file.");
            if (!file.isFile) fail(label ~ ": not a file.");
            auto opened = openReal(file);
            const size = opened.size;
            if (size > IMAGE_MAX_BYTES) fail(format("%s is %.1f MB; the limit is 5 MB per image.", label, size / 1_048_576.0));
            files ~= ImageFile(x.name.isNull ? file.baseName : x.name.get, size ? opened.rawRead(new ubyte[cast(size_t) size]).idup : null);
            continue;
        }
        const encoded = data.replaceFirst(ctRegex!`^data:[^,]*,`, "").replaceAll(ctRegex!`\s+`, "");
        if (encoded.length > (IMAGE_MAX_BYTES + 2) / 3 * 4) fail(label ~ " is over 5 MB; the limit is 5 MB per image.");
        if (encoded.matchFirst(ctRegex!`^[A-Za-z0-9+/]*={0,2}$`).empty) fail(label ~ ": data is not base64.");
        try files ~= ImageFile(x.name.get(""), Base64.decode(encoded.length % 4 ? encoded ~ "==="[0 .. 4 - encoded.length % 4] : encoded));
        catch (Base64Exception) fail(label ~ ": data is not base64.");
    }
    return files;
}

struct AttachmentView
{
    @doc("e.g. A-12") RefArg attachment;
}

@tool("attachment_view", `Look at an image someone posted in a conversation. Messages show images as markers like "[image A-12: name.png]"; pass the A-n here to see the image itself. Only do so when you need to: an image costs far more than text.`)
Picture attachmentView(ref Caller c, AttachmentView a)
{
    import std.file : readFile = read;
    import std.math : round;

    const x = c.company.conversations.attachment(AttachmentId(a.attachment.id));
    const size = x.bytes < 1024 ? x.bytes.to!string ~ " bytes" : (cast(long) round(x.bytes / 1024.0)).to!string ~ " KB";
    return Picture("A-" ~ x.id.to!string ~ ": " ~ x.mime ~ ", " ~ size ~ ", posted by " ~ x.author ~ " in C-" ~ x.conversation_id.to!string ~ " at " ~ x.created_at, x.mime,
        cast(immutable(ubyte)[]) readFile(x.file));
}

// A written conversation reference: "C-5", or "C-5:812" for one of its messages.
private ConversationId conversationIn(string reference, out Nullable!MessageId message)
{
    import std.regex : ctRegex, matchFirst;

    auto m = reference.matchFirst(ctRegex!(`^\s*C-?([1-9]\d{0,15}):([1-9]\d{0,15})\s*$`, "i"));
    if (m.empty) return ConversationId(parseId(reference));
    message = MessageId(m[2].to!long);
    return ConversationId(m[1].to!long);
}

// Where only a conversation can be meant, one of its messages stands for it.
private ConversationId conversationOf(string reference)
{
    Nullable!MessageId message;
    return conversationIn(reference, message);
}

// What a send to another company says: delivery is tried at once, and the caller is told when it has not gone through yet.
private string sent(ref Caller c, ConversationId id, string said)
{
    c.company.peerChats.drain();
    final switch (c.company.peerChats.delivery(id))
    {
    case PeerDelivery.failed: return said ~ ". Delivery failed. Serve will retry.";
    case PeerDelivery.queued: return said ~ ". Queued for delivery.";
    case PeerDelivery.held: return said ~ ". Held: the two companies are not paired at present.";
    case PeerDelivery.refused: return said ~ ". Not delivered: " ~ c.company.peerChats.refusal(id);
    case PeerDelivery.delivered: return said;
    }
}

private string withWarning(ref Caller c, string said, string message)
{
    const warning = c.company.org.retiredMentions(message);
    return warning.length ? said ~ "\n" ~ warning : said;
}

struct ConvOpen
{
    @doc("Local handles, or one @company:handle for a private text chat with someone in a company yours is paired with, called by the name the pair has here. Agents need role permission to open and reply. Omit images, tags, about and collaboration_id for peer chats.") string[] members;
    @doc("Optional; an untitled chat is named after the people in it") Nullable!string title;
    @doc("Explicitly request one human collaboration alert for a new purpose-named 1:1. Supply a stable retry key; identical retries return the original chat, changed intent is refused. Dedup lasts while its event exists. Requires an active agent, one active human, title and opening message.")
    Nullable!string collaboration_id;
    @doc("What this conversation is meant to settle") Nullable!string agenda;
    @doc("Opening message") Nullable!string message;
    @doc(IMAGES) @optional ImageArg[] images;
    @doc(TAGS) @optional string[] tags;
    @doc(`References this concerns, e.g. ["T-12","kb:deploy-process"]`) @optional string[] about;
    @doc(AT_ONCE) @optional bool urgent;
}

@tool("conv_open", "Open a recorded conversation with one or more staff (agents or humans). For several rounds of joint work, open a new purpose-named 1:1 chat: state the goal, why you need to work together and the first step; keep follow-up there. When human collaboration needs their attention, supply a stable collaboration_id for one alert; reuse it for unchanged retries. Ordinary chats omit it. A choice belongs on ask_decision; a one-off human action on ask_assistance. For an existing topic, prefer conv_post on the earlier conversation (find it with search or conv_list); open a new one for a new subject. Give group discussions a clear title, an agenda and tags.")
string convOpen(ref Caller c, ConvOpen a)
{
    if (!a.collaboration_id.isNull && (a.collaboration_id.get.length < 1 || a.collaboration_id.get.length > 128))
        fail("Bad arguments for conv_open: collaboration_id: " ~ (a.collaboration_id.get.length ? "Too big: expected string to have <=128 characters" : "Too small: expected string to have >=1 characters"));
    const peer = PeerChats.addressed(a.members);
    if (peer && a.images.length) fail("Peer chats support text only.");
    OpenConversation open = {
        by: c.staff, title: a.title.get(null), agenda: a.agenda.get(null), members: a.members, message: a.message.get(null), tags: a.tags, about: a.about,
        urgent: a.urgent, images: read(c, a.images), collaboration_id: a.collaboration_id, session: c.session,
    };
    const id = c.company.conversations.start(open);
    if (peer) return sent(c, id, "Opened C-" ~ id.to!string);
    return withWarning(c, "Opened C-" ~ id.to!string, a.message.get(""));
}

struct ConvPost
{
    @doc("e.g. C-5") RefArg conversation;
    @doc("May be empty when images are given") string message;
    @doc(AT_ONCE) @optional bool urgent;
    @doc(IMAGES) @optional ImageArg[] images;
}

@tool("conv_post", "Post a message to a conversation you are a member of, or answer once where you were @mentioned without being a member (you do not join). In a chat of two the other person is notified; in a group chat only the people you @mention and the author you are answering are woken (humans see everything). @handle mentions notify that person even if they are not a member. Posting to a concluded conversation reopens it. Peer chats accept participant text only. Mentions and references in remote messages are literal.")
string convPost(ref Caller c, ConvPost a)
{
    const id = conversationOf(a.conversation.text);
    const peer = !c.company.peerChats.link(id, c.staff).isNull;
    if (peer && a.images.length) fail("Peer chats support text only.");
    const posted = c.company.conversations.post(id, c.staff, a.message, a.urgent, read(c, a.images), Nullable!StaffId.init, c.session);
    if (peer) return sent(c, id, "Posted");
    auto attached = c.company.db.all("SELECT id FROM attachments WHERE message_id=? ORDER BY id", posted).map!(x => "A-" ~ x["id"].get!long.to!string).array;
    return withWarning(c, attached.length ? "Posted with " ~ attached.join(", ") : "Posted", a.message);
}

struct ConvRead
{
    @doc("e.g. C-5, or C-5:812 for one post and its surroundings") RefArg conversation;
    @doc("How many messages, 0-200: the latest, or the next page from before_id/after_id; with a post named, those up to and including it. Agents must give this unless they name a post.") Nullable!long limit;
    Nullable!long before_id, after_id;
    @doc("Message ID to centre on (same as C-5:812); must belong to this conversation. Not combinable with before_id or after_id.") Nullable!long around_id;
    @doc("Centered read: older messages to include, 0-100 (default 0)") Nullable!long before;
    @doc("Centered read: newer messages to include, 0-100 (default 0)") Nullable!long after;
}

static assert(AROUND_MAX == 100 && AROUND_DEFAULT == 0, "conv_read's descriptions state these limits");

@tool("conv_read", `Read a conversation transcript (ordinary local conversations are open to all, cross-company chats only to participants). Say how much you need. "C-5:812" names one post (message 812) and returns just that post; add before/after to include that many older/newer messages around it (oldest first; the reply says whether more exists either side). Or give limit for the latest N messages of "C-5", paging back with before_id (or forward with after_id) and the same limit; limit 0 returns only the header. A message ID is "id" here, "message_id" in search, or the last number of a web link …/#/conversations/C-5/message/812.`)
Transcript convRead(ref Caller c, ConvRead a)
{
    Nullable!MessageId named;
    const id = conversationIn(a.conversation.text, named);
    if (!named.isNull && !a.around_id.isNull && a.around_id.get != named.get.value)
        fail(a.conversation.text ~ " already names message " ~ named.get.to!string ~ "; around_id " ~ a.around_id.get.to!string ~ " conflicts with it. Give one anchor.");
    // An agent chooses how much of a transcript enters its context; a person keeps the default page.
    if (named.isNull && a.around_id.isNull && a.limit.isNull && a.before.isNull && a.after.isNull && c.company.org.staff(c.staff).kind == StaffKind.agent)
        fail("Say how much of C-" ~ id.to!string ~ " to read: name a post (C-" ~ id.to!string
            ~ ":<message id>, with before/after for context), or give limit (1-200) for the latest messages, or with before_id/after_id to page.");
    Nullable!MessageId message(Nullable!long n) => n.isNull ? Nullable!MessageId.init : Nullable!MessageId(MessageId(n.get));
    ReadOptions options = {after_id: message(a.after_id), before_id: message(a.before_id), around_id: a.around_id.isNull ? named : message(a.around_id), limit: a.limit,
        before: a.before, after: a.after};
    return c.company.conversations.view(id, c.staff, options);
}

struct ConvList
{
    @doc("Default true; false lists the whole organisation") Nullable!bool mine;
    Nullable!ConversationKind kind;
    Nullable!ConversationStatus status;
    @doc(TAGS) @optional string[] tags;
    Nullable!long limit;
}

@tool("conv_list", "List conversations, most recently active first. Defaults to the ones you are in.")
ConversationLine[] convList(ref Caller c, ConvList a)
{
    ConversationFilter filter = {reader: c.staff, member: a.mine.get(true) ? c.staff : StaffId.init, kind: a.kind, status: a.status, tags: a.tags};
    if (!a.limit.isNull) filter.limit = a.limit.get;
    return c.company.conversations.list(filter);
}

struct ConvInvite
{
    @doc("e.g. C-5") RefArg conversation;
    @doc("Handles to invite") string[] members;
}

@tool("conv_invite", "Bring more staff (agents or humans) into a conversation.")
string convInvite(ref Caller c, ConvInvite a)
{
    const invited = c.company.conversations.invite(conversationOf(a.conversation.text), c.staff, a.members);
    return "Invited " ~ (invited.length ? invited.join(", ") : "nobody new");
}

struct ConvEdit
{
    @doc("e.g. C-5") RefArg conversation;
    Nullable!string title, agenda;
    @doc(TAGS) Nullable!(string[]) tags;
}

@tool("conv_edit", "Retitle a conversation, revise its agenda, or set its tags so it can be found later.")
string convEdit(ref Caller c, ConvEdit a)
{
    c.company.conversations.edit(conversationOf(a.conversation.text), a.title, a.agenda, a.tags);
    return "Updated";
}

struct ConvConclude
{
    @doc("e.g. C-5") RefArg conversation;
    string summary;
}

@tool("conv_conclude", "Mark a conversation concluded and record its outcome: what was decided and what follows. The summary is what future searches will find, so make it stand on its own.")
string convConclude(ref Caller c, ConvConclude a)
{
    c.company.conversations.conclude(conversationOf(a.conversation.text), c.staff, a.summary);
    return "Concluded";
}

struct Escalate
{
    @doc("One line") string subject;
    @doc("What happened, what you tried, what you need decided") string body;
    @doc(`"manager" (default), "human", or a handle`) Nullable!string to;
    @doc("Related ticket") Nullable!RefArg ticket;
    @doc("Others who should be in the discussion") Nullable!(string[]) invite;
    @doc("Also set the ticket to blocked") Nullable!bool block_ticket;
}

@tool("escalate", "Raise a question, concern or problem you cannot or should not resolve alone. Opens a recorded discussion, sent at once, with your manager (default), the nearest human, or a named person, and notes it on the ticket. Do this as soon as things go sideways rather than guessing or pushing on.")
Escalated escalate(ref Caller c, Escalate a)
{
    Escalation p = {by: c.staff, subject: a.subject, body: a.body, to: a.to.get(null), ticket: a.ticket.isNull ? TicketId.init : TicketId(a.ticket.get.id),
        invite: a.invite.get(null), blockTicket: a.block_ticket.get(false)};
    return c.company.conversations.escalate(p);
}

unittest
{
    import std.algorithm : startsWith;
    import std.exception : collectExceptionMsg;

    import vibe.data.json : Json;

    import std.file : rmdirRecurse;
    import std.path : dirName;

    import headcount.company : testCompany;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire;
    import headcount.db : tempDbPath;
    import headcount.tools : allTools;

    auto company = testCompany();
    scope (exit) company.close();
    auto home = dirName(tempDbPath("conversation-tools")); // posted images are stored under the company home
    scope (exit) rmdirRecurse(home);
    company.db.context = new CompanyContext(home);
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id, ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    company.org.hire(Hire(handle: "bob", kind: StaffKind.agent));
    auto tools = allTools();
    auto asManu = Caller(company, manu), asAda = Caller(company, ada);
    string text(ref Caller c, string name, Json args) => tools.call(c, name, args).text;

    // Open, post, read.
    assert(text(asAda, "conv_open", Json(["members": Json([Json("manu")]), "title": Json("Store"), "message": Json("Shall I start?")])) == "Opened C-1");
    assert(text(asManu, "conv_post", Json(["conversation": Json("C-1"), "message": Json("Yes.")])) == "Posted");
    assert(text(asManu, "conv_post", Json(["conversation": Json(1), "message": Json("And go on."), "urgent": Json(true)])) == "Posted");
    auto read = tools.call(asAda, "conv_read", Json(["conversation": Json("C-1"), "limit": Json(2)])).value;
    assert(read["id"] == "C-1" && read["title"] == "Store" && read["total_messages"] == 3 && read["messages"].length == 2 && read["messages"][1]["body"] == "And go on.");
    const second = read["messages"][0]["id"].get!long;
    auto one = tools.call(asAda, "conv_read", Json(["conversation": Json("C-1:" ~ second.to!string)])).value;
    assert(one["messages"].length == 1 && one["messages"][0]["body"] == "Yes." && one["window"].type == Json.Type.object);
    auto upTo = tools.call(asAda, "conv_read", Json(["conversation": Json("C-1:" ~ second.to!string), "limit": Json(2)])).value["messages"];
    assert(upTo.length == 2 && upTo[0]["body"] == "Shall I start?" && upTo[1]["body"] == "Yes.");
    assert(collectExceptionMsg(text(asAda, "conv_read", Json(["conversation": Json("C-1:" ~ second.to!string), "limit": Json(2), "after": Json(1)]))).startsWith("around_id reads a window by itself"));
    assert(collectExceptionMsg(text(asAda, "conv_read", Json(["conversation": Json("C-1")])))
        == "Say how much of C-1 to read: name a post (C-1:<message id>, with before/after for context), or give limit (1-200) for the latest messages, or with before_id/after_id to page.");
    assert(collectExceptionMsg(text(asAda, "conv_read", Json(["conversation": Json("C-1:" ~ second.to!string), "around_id": Json(second + 1)])))
        == "C-1:" ~ second.to!string ~ " already names message " ~ second.to!string ~ "; around_id " ~ (second + 1).to!string ~ " conflicts with it. Give one anchor.");
    assert(tools.call(asManu, "conv_read", Json(["conversation": Json("C-1")])).value["messages"].length == 3);

    // An image by its bytes; a path is for agent sessions. A post stands for its conversation.
    enum PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    assert(text(asManu, "conv_post", Json(["conversation": Json("C-1:" ~ second.to!string), "message": Json(""), "images": Json([Json(["name": Json("dot.png"), "data": Json("data:image/png;base64," ~ PNG)])])]))
        == "Posted with A-1");
    assert(collectExceptionMsg(text(asManu, "conv_post", Json(["conversation": Json("C-1"), "message": Json("x"), "images": Json([Json(["path": Json("a.png")])])])))
        == "a.png: attaching by path is for agent sessions; send the image as data.");
    assert(collectExceptionMsg(text(asManu, "conv_post", Json(["conversation": Json("C-1"), "message": Json("x"), "images": Json([Json.emptyObject])])))
        == "image 1: give either data (base64) or path, not both or neither.");
    assert(collectExceptionMsg(text(asManu, "conv_post", Json(["conversation": Json("C-1"), "message": Json("x"), "images": Json([Json(["data": Json("not base64!")])])])))
        == "image 1: data is not base64.");

    // List, invite, edit, conclude.
    assert(tools.call(asAda, "conv_list", Json.emptyObject).value.length == 1 && tools.call(asAda, "conv_list", Json(["status": Json("concluded")])).value.length == 0);
    assert(collectExceptionMsg(text(asAda, "conv_list", Json(["kind": Json("party")]))) == "Bad arguments for conv_list: kind: Invalid option: expected one of \"chat\"|\"escalation\"|\"decision\"");
    const post = Json("C-1:" ~ second.to!string);
    assert(text(asAda, "conv_invite", Json(["conversation": post, "members": Json([Json("bob")])])) == "Invited @bob");
    assert(text(asAda, "conv_invite", Json(["conversation": Json("C-1"), "members": Json([Json("bob")])])) == "Invited nobody new");
    assert(text(asAda, "conv_edit", Json(["conversation": post, "title": Json("The store"), "tags": Json([Json("d")])])) == "Updated");
    assert(company.conversations.get(ConversationId(1)).title == "The store");
    assert(text(asAda, "conv_conclude", Json(["conversation": post, "summary": Json("Started.")])) == "Concluded");
    assert(tools.call(asAda, "conv_list", Json(["status": Json("concluded")])).value.length == 1);

    // An escalation with no manager goes to the nearest person, as an urgent conversation of its own.
    auto raised = tools.call(asAda, "escalate", Json(["subject": Json("The build is red"), "body": Json("Tests fail on master and I did not change them.")])).value;
    assert(raised["escalated_to"] == "@manu" && company.conversations.get(ConversationId(raised["conversation"].get!string[2 .. $].to!long)).title == "Escalation: The build is red");
    assert(collectExceptionMsg(text(asManu, "escalate", Json(["subject": Json("x"), "body": Json("y"), "to": Json("manu")]))).startsWith("Nobody to escalate to"));

    // A mention of someone retired for good is pointed out.
    company.db.run("UPDATE staff SET status='retired', admin_retired_at='2026-12-01T00:00:00.000Z' WHERE handle='bob'");
    assert(text(asManu, "conv_post", Json(["conversation": Json("C-1"), "message": Json("@bob are you there?")])) == "Posted\n@bob is retired; ask a manager to reassign or revive.");

    // Of a named post, as many are given as are asked for, up to the most of any page.
    company.db.run("INSERT INTO conversations (id,kind,title,status,created_by,created_at,updated_at) SELECT 77,kind,'Long',status,created_by,created_at,updated_at FROM conversations WHERE id=1");
    company.db.run("INSERT INTO messages (conversation_id,author_id,body,created_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<250) SELECT 77,?,'m'||i,'2026-01-01' FROM n", ada);
    const last = "C-77:" ~ company.db.get("SELECT MAX(id) id FROM messages WHERE conversation_id=77")["id"].get!long.to!string;
    foreach (n; [1, 101, 150, 200])
    {
        auto page = tools.call(asAda, "conv_read", Json(["conversation": Json(last), "limit": Json(n)])).value["messages"];
        assert(page.length == n && page[n - 1]["body"] == "m250" && page[0]["body"] == "m" ~ (251 - n).to!string);
    }
    assert(tools.call(asAda, "conv_read", Json(["conversation": Json(last), "limit": Json(0)])).value["messages"].length == 0);
    foreach (n; [-1, 201]) assert(collectExceptionMsg(text(asAda, "conv_read", Json(["conversation": Json(last), "limit": Json(n)]))) == "limit must be a whole number from 0 to 200.");
}

// Chats between two companies, on one server and on two, through the tools.
unittest
{
    import std.algorithm : canFind, startsWith;
    import std.exception : collectExceptionMsg;
    import std.file : rmdirRecurse;
    import std.path : buildPath, dirName;

    import core.time : seconds;
    import std.datetime : Clock, DateTime, SysTime, UTC;
    import std.uuid : randomUUID;

    import vibe.data.json : Json, parseJsonString;

    import headcount.company : Company, testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.conversations : ConversationPage, IndexMode, ReadOptions;
    import headcount.company.peerchats : APART, PeerChats, PeerDelivery, PeerLink, PeerSending, REFUSED, UNTIED;
    import headcount.company.knowledgequery : KnowledgeQuery;
    import headcount.company.org : Hire;
    import headcount.db : now, tempDbPath, timestamp;
    import headcount.forge.http : Ask;
    import headcount.pairs : By, give, Line, OPERATIONS, Pairs, Party;
    import headcount.tools : allTools, Caller;

    // Companies, each with an agent called alex, a person and a bystander. Two of them may have one ID, on different servers.
    Company[] every;
    Company set(string id, string tag)
    {
        auto c = testCompany();
        c.db.context = new CompanyContext(dirName(tempDbPath("peer-" ~ tag)), id);
        c.testPosition("worker", "Worker");
        const boss = c.org.hire(Hire(handle: "boss", kind: StaffKind.human)).id;
        c.org.hire(Hire(handle: "alex", kind: StaffKind.agent, position: "worker"));
        c.org.hire(Hire(handle: "outsider", kind: StaffKind.agent));
        c.db.run("INSERT INTO company (singleton,id,name,home,owner_id) VALUES (1,?,?,?,?)", id, id, c.context.home, boss.value);
        every ~= c;
        return c;
    }

    // Whoever manages each of them, and grants what another has just asked for.
    const BOSS = By(1, "boss");
    void granted(Pairs there, string uid)
    {
        const asked = there.list(uid)[$ - 1];
        there.grant(uid, BOSS, asked.request, asked.terms, null);
    }

    bool repeat;
    // Servers, each keeping the access its companies have; and the line between them.
    const kept = dirName(tempDbPath("peer-pairs"));
    auto clock = SysTime(DateTime(2026, 12, 29, 10, 0, 0), UTC());
    auto line = new Line;
    Pairs[] opened;
    Pairs server(string id, string address, Company[] here)
    {
        auto pairs = new Pairs(buildPath(kept, id ~ ".db"), id);
        opened ~= pairs;
        pairs.clock = () => clock;
        pairs.wire = line;
        pairs.address = address;
        pairs.manages = (string uid, long staff) => staff == BOSS.staff;
        pairs.party = (string uid) {
            foreach (c; here)
                if (c.uid == uid) return Party(id, uid, c.context.id, c.context.id);
            return Party.init;
        };
        if (address.length) line.at[address] = pairs;
        foreach (c; here)
            (Company me) {
                me.pairs = pairs;
                pairs.use(me.uid, "chat", me.peerChats);
                me.peerChats.bindLegacy((const PeerLink chat) {
                    foreach (other; here)
                        if (other !is me && other.context.id == chat.peer_company && other.peerChats.ends(chat.link, chat.peer_staff, chat.local_staff.value))
                            return Party(id, other.uid, chat.peer_company, chat.peer_company);
                    return Party.init;
                });
            }(c);
        return pairs;
    }

    auto alpha = set("alpha", "alpha"), beta = set("beta", "beta"), gamma = set("gamma", "gamma"), delta = set("delta", "delta");
    auto eps = set("eps", "eps"), zeta = set("zeta", "zeta"), second = set("zeta", "zeta-second"); // two companies that have the ID zeta, one after the other
    auto hl = set("headcount", "hc-linux"), hp = set("headcount", "hc-pc");
    scope (exit)
    {
        foreach (pairs; opened) pairs.close();
        foreach (c; every)
        {
            const home = c.context.home;
            c.close();
            rmdirRecurse(home);
        }
        rmdirRecurse(kept);
    }
    auto s = server("S", null, [alpha, beta, gamma, delta]);
    auto tools = allTools();
    string as(Company c, string who, string tool, Json args)
    {
        auto caller = Caller(c, c.org.staff(who).id);
        return tools.call(caller, tool, args).text;
    }

    string open(Company c, string to, string message = "Hiddenpayload hello") =>
        as(c, "alex", "conv_open", Json(["members": Json([Json(to)]), "title": Json("Privatetopic"), "message": Json(message)]));
    string post(Company c, string who, long conversation, string message) =>
        as(c, who, "conv_post", Json(["conversation": Json(conversation), "message": Json(message)]));
    void allow(Company c, bool yes) { c.db.run("UPDATE positions SET cross_company_send=? WHERE slug='worker'", yes); }
    long count(Company c, string table) => c.db.get("SELECT COUNT(*) n FROM " ~ table)["n"].get!long;
    string lastNotice(Company c) => c.db.get("SELECT body FROM notices ORDER BY id DESC LIMIT 1")["body"].get!string;
    void queued(Company c, string message) // written and waiting, with nothing yet carried
    {
        c.peerChats.post(c.peerChats.link(ConversationId(c is alpha || c is gamma ? 1 : 2)).get, c.org.staff("alex").id, message, false, SessionId.init);
    }

    // An ordinary chat in beta first, so the two sides number their conversations differently.
    assert(as(beta, "outsider", "conv_open", Json(["members": Json([Json("boss")]), "message": Json("Ordinary local post")])) == "Opened C-1");

    // An agent needs its role's leave. With that leave on both sides, two companies of one server are still nothing to each other.
    assert(collectExceptionMsg(open(alpha, "@beta:alex")) == "Your current role does not allow cross-company sends.");
    allow(alpha, true);
    allow(beta, true);
    enum NOT_PAIRED = ". A manager of each company has to agree to it first.";
    assert(collectExceptionMsg(open(alpha, "@beta:alex")) == "Your company is not paired with one it calls beta" ~ NOT_PAIRED);
    // One company's manager asking is not both agreeing.
    const first = s.ask(alpha.uid, BOSS, Party(null, beta.uid), OPERATIONS, OPERATIONS, null, repeat).request;
    assert(collectExceptionMsg(open(alpha, "@beta:alex")) == "Your company is not paired with one it calls beta" ~ NOT_PAIRED);
    assert(collectExceptionMsg(open(beta, "@alpha:alex")) == "Your company is not paired with one it calls alpha" ~ NOT_PAIRED);
    assert(count(alpha, "conversations") == 0 && count(beta, "conversations") == 1 && count(alpha, "peer_chat_outbox") == 0);
    granted(s, beta.uid);

    // Paired, the address must name a company this one is paired with, and not itself.
    assert(collectExceptionMsg(open(alpha, "@gamma:alex")) == "Your company is not paired with one it calls gamma" ~ NOT_PAIRED);
    assert(collectExceptionMsg(open(alpha, "@alpha:boss")) == "Use a plain @handle in your own company.");
    assert(collectExceptionMsg(as(alpha, "alex", "conv_open", Json(["members": Json([Json("@beta:alex")]), "tags": Json([Json("x")]), "message": Json("hi")])))
        == "Use one @company:handle with text only. Peer chats do not accept tags, links or collaboration alerts.");
    assert(count(alpha, "conversations") == 0);

    // Opened and delivered at once: each side has its own conversation and message numbers, and the other is told.
    assert(open(alpha, "@beta:alex") == "Opened C-1");
    const alexB = beta.org.staff("alex").id, alexA = alpha.org.staff("alex").id;
    auto there = beta.conversations.view(ConversationId(2), alexB, ReadOptions(limit: Nullable!long(5)));
    assert(there.title == "Privatetopic" && there.members == ["@alex", "@alpha:alex"] && there.cross_company.get && there.delivery.get == PeerDelivery.delivered);
    assert(there.messages.length == 1 && there.messages[0].author == "@alpha:alex" && there.messages[0].body == "Hiddenpayload hello");
    // Whoever reads it is told that more can be written in it, and that nothing of it is still to arrive. A chat inside the company says nothing of the kind.
    assert(there.sending.get == PeerSending.open && there.waiting.get == 0 && there.refused.isNull && there.certain.get
        && beta.conversations.view(ConversationId(1), beta.org.staff("outsider").id, ReadOptions(limit: Nullable!long(1))).sending.isNull);
    auto told = beta.db.get("SELECT n.body, n.staff_id, e.type, e.summary FROM notices n JOIN events e ON e.id=n.event_id ORDER BY n.id DESC LIMIT 1");
    assert(told["staff_id"] == alexB.value && told["type"] == "message.posted" && told["summary"] == "Cross-company chat"
        && told["body"] == "@alpha:alex in C-2:" ~ there.messages[0].id.to!string ~ " (cross-company, references belong to alpha): Hiddenpayload hello");
    auto inbox = beta.events.inbox(alexB);
    assert(inbox[0].cross_company && inbox[0].origin == beta.refer(ConversationId(2)));
    assert(count(alpha, "peer_chat_outbox") == 0 && count(beta, "peer_chat_received") == 1);

    // The reply comes back under the other company's name, from the one person it was opened with; leave is needed on that side too.
    allow(beta, false);
    assert(collectExceptionMsg(post(beta, "alex", 2, "no leave")) == "Your current role does not allow cross-company sends.");
    allow(beta, true);
    assert(post(beta, "alex", 2, "Reply") == "Posted");
    auto here = alpha.conversations.view(ConversationId(1), alexA, ReadOptions(limit: Nullable!long(5)));
    assert(here.messages.length == 2 && here.messages[1].author == "@beta:alex" && here.messages[1].body == "Reply" && here.members == ["@alex", "@beta:alex"]);
    assert(alpha.db.get("SELECT peer_staff FROM peer_chats WHERE conversation_id=1")["peer_staff"] == alexB.value);
    assert(collectExceptionMsg(as(beta, "alex", "conv_post", Json(["conversation": Json(2), "message": Json(""), "images": Json([Json(["data": Json("AAAA")])])])))
        == "Peer chats support text only.");
    assert(collectExceptionMsg(post(beta, "alex", 2, "  ")) == "A peer message needs text.");

    // Whether the other company has such a person is for it to say. It has not: the chat is refused there, and its author is told here.
    assert(open(alpha, "@beta:nobody", "Anyone there?") == "Opened C-2. Not delivered: Cross-company recipient unavailable.");
    assert(alpha.peerChats.delivery(ConversationId(2)) == PeerDelivery.refused && count(beta, "conversations") == 2
        && lastNotice(alpha) == "@beta:nobody was not sent what you wrote in C-2: their company did not accept it. Cross-company recipient unavailable.");
    assert(collectExceptionMsg(post(alpha, "alex", 2, "Hello?")) == "The other company did not accept this chat: Cross-company recipient unavailable.");
    auto shut = alpha.conversations.view(ConversationId(2), alexA, ReadOptions(limit: Nullable!long(5)));
    assert(shut.sending.get == PeerSending.closed && shut.refused.get == "Cross-company recipient unavailable." && shut.waiting.get == 0 && shut.delivery.get == PeerDelivery.refused);
    // People write to each other the same way, with no role to ask.
    assert(as(alpha, "boss", "conv_open", Json(["members": Json([Json("@beta:boss")]), "message": Json("From a person")])) == "Opened C-3");
    assert(beta.conversations.view(ConversationId(3), beta.org.staff("boss").id, ReadOptions(limit: Nullable!long(5))).messages[0].author == "@alpha:boss");

    // Nobody else in the company can read it, find it, list it, link to it or change it.
    foreach (viewer; ["outsider", "boss"])
    {
        const who = beta.org.staff(viewer).id;
        foreach (call; [["conv_read", `{"conversation":"C-2:2"}`], ["conv_read", `{"conversation":2,"limit":0}`], ["conv_post", `{"conversation":2,"message":"Join"}`],
                ["conv_invite", `{"conversation":2,"members":["outsider"]}`], ["conv_edit", `{"conversation":2,"title":"Changed"}`],
                ["conv_conclude", `{"conversation":2,"summary":"Done"}`], ["subscribe", `{"target_type":"conversation","target":"C-2"}`]])
            assert(collectExceptionMsg(as(beta, viewer, call[0], parseJsonString(call[1]))) == "No such conversation: C-2", call[0]);
        assert(!as(beta, viewer, "conv_list", Json(["mine": Json(false)])).canFind("Privatetopic"));
        const hits = as(beta, viewer, "search", Json(["query": Json("Hiddenpayload Privatetopic")]));
        assert(!hits.canFind("Privatetopic") && !hits.canFind("Hiddenpayload"));
        assert(beta.conversations.page(ConversationPage(member: who, mode: IndexMode.discover, query: "Hiddenpayload")).rows.length == 0);
        assert(beta.knowledgeSearch.search(who, KnowledgeQuery(query: "Privatetopic"))["counts"]["conversations"] == 0);
        assert(collectExceptionMsg(beta.links.link("C-2", "C-1", who)) == "No such conversation: C-2");
    }
    foreach (e; beta.events.recent()) assert(!e.summary.canFind("Cross-company") && !e.summary.canFind("Hiddenpayload"));
    assert(as(beta, "alex", "search", Json(["query": Json("Hiddenpayload")])).canFind("@alpha:alex"));
    assert(as(beta, "alex", "conv_list", Json.emptyObject).canFind("cross_company"));
    assert(beta.knowledgeSearch.search(alexB, KnowledgeQuery(query: "Privatetopic"))["counts"]["conversations"] == 1);
    assert(beta.conversations.view(ConversationId(1), beta.org.staff("outsider").id, ReadOptions(limit: Nullable!long(1))).messages[0].body == "Ordinary local post");

    // ── a pair is ended, and made again ──
    // A message is written and waiting when beta's manager ends the pair. It stays where it is: nothing is delivered, and nobody is woken.
    queued(alpha, "Written before the end");
    const messagesB = count(beta, "messages"), noticesB = count(beta, "notices");
    assert(s.end(beta.uid, BOSS, first).state == "ended");
    alpha.peerChats.drain();
    beta.peerChats.drain();
    assert(alpha.peerChats.delivery(ConversationId(1)) == PeerDelivery.held && count(beta, "messages") == messagesB && count(beta, "notices") == noticesB);
    // Having written to each other gives no leave to go on: not to an agent, not to a person, not to answer and not to begin anew.
    assert(collectExceptionMsg(post(alpha, "alex", 1, "more")) == APART && collectExceptionMsg(post(beta, "alex", 2, "more")) == APART);
    assert(collectExceptionMsg(post(beta, "boss", 3, "A person answers")) == APART && collectExceptionMsg(open(alpha, "@beta:alex")).canFind("is not paired"));
    // Each still has all that was written, under the names it was written under.
    here = alpha.conversations.view(ConversationId(1), alexA, ReadOptions(limit: Nullable!long(5)));
    assert(here.messages.length == 3 && here.messages[1].author == "@beta:alex" && here.members == ["@alex", "@beta:alex"] && here.delivery.get == PeerDelivery.held);
    assert(here.sending.get == PeerSending.apart && here.waiting.get == 1 && here.refused.isNull && here.certain.get); // and says, before anybody writes, that no more can be written for now
    // A manager sees with which company chats are held, how much waits and by what IDs to pair with it: not whose chats, nor a word of them.
    auto seen = alpha.peerChats.peers();
    assert(seen.length == 1 && seen[0].name == "beta" && seen[0].server.get == "S" && seen[0].company.get == beta.uid && !seen[0].paired && seen[0].chats == 3
        && seen[0].waiting == 1 && !seen[0].since.isNull);
    // The server starts again, and one manager asks anew: it is held still.
    s.close();
    s = server("S", null, [alpha, beta, gamma, delta]);
    alpha.peerChats.drain();
    const again = s.ask(beta.uid, BOSS, Party(null, alpha.uid), OPERATIONS, OPERATIONS, null, repeat).request;
    alpha.peerChats.drain();
    beta.peerChats.drain();
    assert(alpha.peerChats.delivery(ConversationId(1)) == PeerDelivery.held && count(beta, "messages") == messagesB && count(beta, "notices") == noticesB);
    // Both having agreed again, what waited goes, once.
    granted(s, alpha.uid);
    alpha.peerChats.drain();
    alpha.peerChats.drain();
    assert(alpha.peerChats.delivery(ConversationId(1)) == PeerDelivery.delivered && count(beta, "messages") == messagesB + 1 && count(beta, "notices") == noticesB + 1
        && alpha.peerChats.peers()[0].paired && alpha.peerChats.peers()[0].waiting == 0);

    // A delivery whose acknowledgement was lost is not written twice, and wakes nobody twice.
    const before = count(beta, "messages");
    const repeated = beta.db.get("SELECT delivery FROM peer_chat_received ORDER BY rowid DESC LIMIT 1")["delivery"].get!string;
    alpha.db.run("INSERT INTO peer_chat_outbox (delivery,conversation_id,message_id,opening,urgent) VALUES (?,1,NULL,0,0)", repeated);
    alpha.peerChats.drain();
    assert(count(beta, "messages") == before && count(beta, "notices") == noticesB + 1 && alpha.db.get("SELECT COUNT(*) n FROM peer_chat_outbox WHERE refused IS NULL")["n"] == 0);

    // What waits for a company this one is no longer paired with can be given up by a manager: its author is told, and it never arrives.
    const bossA = alpha.org.staff("boss").id;
    queued(alpha, "Never to arrive");
    assert(collectExceptionMsg(alpha.peerChats.drop("beta", "S", beta.uid, bossA)) == "These two companies are paired: what waits is on its way.");
    s.end(alpha.uid, BOSS, again);
    assert(alpha.peerChats.drop("beta", "S", beta.uid, bossA) == 1 && alpha.peerChats.delivery(ConversationId(1)) == PeerDelivery.delivered);
    assert(lastNotice(alpha) == "@beta:alex was not sent the last message you wrote in C-1: the two companies were not paired, and @boss gave up what was waiting.");
    give(s, alpha.uid, s, beta.uid, BOSS);
    alpha.peerChats.drain();
    assert(count(beta, "messages") == before);

    // A tool server in another process leaves its send for the host, signed with its session's token.
    const session = SessionId(alpha.db.insert("INSERT INTO sessions (staff_id,status,token,created_at,updated_at) VALUES (?,'running','s3cret',?,?)", alexA, now(), now()));
    auto args = Json(["conversation": Json("C-1"), "message": Json("From the tool server")]);
    assert(alpha.peerChats.sends("conv_post", args) && alpha.peerChats.sends("conv_open", Json(["members": Json([Json("@beta:alex")])]))
        && !alpha.peerChats.sends("conv_open", Json(["members": Json([Json("boss")])])) && !alpha.peerChats.sends("conv_read", args));
    string made(string token, string tool, Json asked)
    {
        const id = randomUUID().toString, expires = timestamp(Clock.currTime(UTC()) + 15.seconds), intent = Json(["name": Json(tool), "args": asked]).toString;
        alpha.db.run("INSERT INTO peer_chat_requests (id,session_id,expires_at,intent,proof) VALUES (?,?,?,?,?)", id, session, expires, intent,
            alpha.peerChats.proof(token, session, id, expires, intent));
        alpha.peerChats.serveRequests((StaffId staff, SessionId s, string name, Json a) {
            auto caller = Caller(alpha, staff, s);
            return tools.call(caller, name, a).text;
        });
        auto answer = alpha.db.get("SELECT result,error FROM peer_chat_requests WHERE id=?", id);
        return answer["result"].type == Json.Type.string ? answer["result"].get!string : "ERROR " ~ answer["error"].get!string;
    }

    // Inside the host's transaction the send is only queued; the host's next pass delivers it.
    assert(made("s3cret", "conv_post", args) == "Posted. Queued for delivery.");
    alpha.peerChats.drain();
    assert(beta.conversations.view(ConversationId(2), alexB, ReadOptions(limit: Nullable!long(1))).messages[0].body == "From the tool server");
    assert(made("wrong", "conv_post", args) == "ERROR " ~ REFUSED);
    assert(made("s3cret", "conv_read", Json(["conversation": Json("C-1"), "limit": Json(1)])) == "ERROR " ~ REFUSED);
    allow(alpha, false);
    assert(made("s3cret", "conv_post", args) == "ERROR Your current role does not allow cross-company sends.");
    alpha.db.run("UPDATE peer_chat_requests SET expires_at='2000-01-01T00:00:00.000Z'");
    alpha.peerChats.serveRequests((StaffId staff, SessionId s, string name, Json a) => "");
    assert(alpha.db.get("SELECT COUNT(*) n FROM peer_chat_requests")["n"] == 0);

    // ── chats from before companies were paired ──
    // Two companies wrote to each other under the program that asked for no pair, and one message is still on its way.
    allow(gamma, true);
    allow(delta, true);
    const early = give(s, gamma.uid, s, delta.uid, BOSS);
    assert(open(gamma, "@delta:alex", "Old hello") == "Opened C-1" && post(delta, "alex", 1, "Old reply") == "Posted");
    const alexG = gamma.org.staff("alex").id;
    queued(gamma, "Old and still on its way");
    s.end(gamma.uid, BOSS, early);
    // As that program left them: each chat names the other company by its ID on this server, and by nothing else.
    foreach (c; [gamma, delta]) c.db.run("UPDATE peer_chats SET peer_server=NULL, peer_uid=NULL");
    s.close();
    s = server("S", null, [alpha, beta, gamma, delta]);
    const messagesD = count(delta, "messages"), noticesD = count(delta, "notices");
    gamma.peerChats.drain();
    delta.peerChats.drain();
    // Nobody has agreed to anything: what was on its way is held, and neither may write more. What they had, they keep.
    assert(gamma.peerChats.delivery(ConversationId(1)) == PeerDelivery.held && count(delta, "messages") == messagesD && count(delta, "notices") == noticesD);
    assert(collectExceptionMsg(post(gamma, "alex", 1, "more")) == APART && collectExceptionMsg(post(delta, "alex", 1, "more")) == APART);
    auto old = gamma.conversations.view(ConversationId(1), alexG, ReadOptions(limit: Nullable!long(5)));
    assert(old.messages.length == 3 && old.messages[1].author == "@delta:alex" && old.members == ["@alex", "@delta:alex"]);
    // The other end was found in Delta's records, so the chat is known for what it is: paused until the managers agree, not shut.
    assert(old.sending.get == PeerSending.apart && old.refused.isNull && old.certain.get && old.waiting.get == 1);
    // Its manager finds the company such chats are with, and by what IDs to pair with it.
    auto found = gamma.peerChats.peers();
    assert(found.length == 1 && found[0].name == "delta" && found[0].server.get == "S" && found[0].company.get == delta.uid && !found[0].paired && found[0].chats == 1
        && found[0].waiting == 1);
    // Both agree: the chat goes on where it stopped, under the same names, and what was held arrives once.
    give(s, delta.uid, s, gamma.uid, BOSS);
    gamma.peerChats.drain();
    gamma.peerChats.drain();
    assert(count(delta, "messages") == messagesD + 1 && count(delta, "notices") == noticesD + 1 && gamma.peerChats.delivery(ConversationId(1)) == PeerDelivery.delivered);
    assert(post(delta, "alex", 1, "Answered after both agreed") == "Posted");
    old = gamma.conversations.view(ConversationId(1), alexG, ReadOptions(limit: Nullable!long(5)));
    assert(old.messages.length == 4 && old.messages[3].author == "@delta:alex" && old.messages[3].body == "Answered after both agreed");
    // Where the managers had agreed before the chats were first looked at, nothing is held at all.
    queued(gamma, "Old, with the pair already made");
    foreach (c; [gamma, delta]) c.db.run("UPDATE peer_chats SET peer_server=NULL, peer_uid=NULL");
    s.close();
    s = server("S", null, [alpha, beta, gamma, delta]);
    gamma.peerChats.drain();
    assert(count(delta, "messages") == messagesD + 3 && gamma.peerChats.delivery(ConversationId(1)) == PeerDelivery.delivered);

    // ── a chat from before pairs, whose company has gone, and another has its ID ──
    // Eps and Zeta wrote to each other. A message is still on its way, and so is a chat that Zeta never had word of.
    allow(eps, true);
    allow(zeta, true);
    allow(second, true);
    s.close();
    s = server("S", null, [alpha, beta, gamma, delta, eps, zeta]);
    const once = give(s, eps.uid, s, zeta.uid, BOSS);
    assert(open(eps, "@zeta:alex", "Meant for the first Zeta") == "Opened C-1" && post(zeta, "alex", 1, "From the first Zeta") == "Posted");
    const alexE = eps.org.staff("alex").id;
    eps.peerChats.post(eps.peerChats.link(ConversationId(1)).get, alexE, "Still on its way to the first Zeta", false, SessionId.init);
    OpenConversation never = {by: alexE, members: ["@zeta:boss"], message: "A chat the first Zeta never had word of"};
    assert(eps.peerChats.open(never) == ConversationId(2));
    s.end(eps.uid, BOSS, once);
    foreach (c; [eps, zeta]) c.db.run("UPDATE peer_chats SET peer_server=NULL, peer_uid=NULL");
    // Zeta is gone from the server, or goes by another ID now. Nobody holds the other end: the chats are tied to nobody.
    s.close();
    s = server("S", null, [alpha, beta, gamma, delta, eps]);
    eps.peerChats.drain();
    auto lost = eps.peerChats.peers();
    assert(lost.length == 1 && lost[0].name == "zeta" && lost[0].server.isNull && lost[0].company.isNull && !lost[0].paired && lost[0].chats == 2 && lost[0].waiting == 2);
    assert(collectExceptionMsg(post(eps, "alex", 1, "more")) == UNTIED && eps.peerChats.delivery(ConversationId(1)) == PeerDelivery.held);
    // The original matching records come back. Even an active pair across a restart cannot reopen either chat.
    assert(zeta.peerChats.ends(eps.peerChats.link(ConversationId(1)).get.link, zeta.org.staff("alex").id.value, alexE.value));
    const priorMessages = count(zeta, "messages"), priorNotices = count(zeta, "notices"), priorReceipts = count(zeta, "peer_chat_received");
    s.close();
    s = server("S", null, [alpha, beta, gamma, delta, eps, zeta]);
    const restored = give(s, eps.uid, s, zeta.uid, BOSS);
    s.close();
    s = server("S", null, [alpha, beta, gamma, delta, eps, zeta]);
    eps.peerChats.drain();
    auto remounted = eps.conversations.view(ConversationId(1), alexE, ReadOptions(limit: Nullable!long(5)));
    assert(remounted.sending.get == PeerSending.closed && remounted.refused.get == UNTIED && !remounted.certain.get
        && remounted.waiting.get == 1 && remounted.delivery.get == PeerDelivery.held && remounted.messages.length == 3);
    assert(collectExceptionMsg(post(eps, "alex", 1, "more")) == UNTIED && eps.peerChats.peers()[0].waiting == 2);
    assert(count(zeta, "messages") == priorMessages && count(zeta, "notices") == priorNotices && count(zeta, "peer_chat_received") == priorReceipts);
    s.end(eps.uid, BOSS, restored);
    // Another company has the ID zeta now. Its having the name makes it nobody's correspondent.
    s.close();
    s = server("S", null, [alpha, beta, gamma, delta, eps, second]);
    eps.peerChats.drain();
    assert(eps.peerChats.peers().length == 1 && eps.peerChats.peers()[0].company.isNull && collectExceptionMsg(post(eps, "alex", 1, "more")) == UNTIED);
    // The two are paired, by both managers. What was written to the first Zeta does not go to this one: neither the message nor the chat that never began.
    const hadChats = count(second, "conversations"), hadMessages = count(second, "messages"), hadNotices = count(second, "notices");
    give(s, eps.uid, s, second.uid, BOSS);
    eps.peerChats.drain();
    eps.peerChats.drain();
    second.peerChats.drain();
    assert(count(second, "conversations") == hadChats && count(second, "messages") == hadMessages && count(second, "notices") == hadNotices && count(second, "peer_chat_received") == 0);
    assert(eps.peerChats.delivery(ConversationId(1)) == PeerDelivery.held && eps.peerChats.delivery(ConversationId(2)) == PeerDelivery.held
        && collectExceptionMsg(post(eps, "alex", 1, "more")) == UNTIED && collectExceptionMsg(post(eps, "alex", 2, "more")) == UNTIED);
    // A chat begun now is with the company that has the name now, and is a chat of its own. What Eps has of the first Zeta it keeps.
    assert(open(eps, "@zeta:alex", "Meant for the second Zeta") == "Opened C-3" && count(second, "conversations") == hadChats + 1 && count(second, "messages") == hadMessages + 1);
    auto both = eps.peerChats.peers();
    assert(both.length == 2 && both[0].company.isNull && both[0].chats == 2 && both[0].waiting == 2 && !both[0].paired
        && both[1].company.get == second.uid && both[1].chats == 1 && both[1].waiting == 0 && both[1].paired);
    auto whole = eps.conversations.view(ConversationId(1), alexE, ReadOptions(limit: Nullable!long(5)));
    assert(whole.messages.length == 3 && whole.messages[1].author == "@zeta:alex" && whole.messages[1].body == "From the first Zeta"
        && whole.waiting.get == 1 && whole.delivery.get == PeerDelivery.held);
    // Whoever reads the old chat is told it is shut for good, and why. That the two are paired now changes nothing: it is not waiting for them.
    assert(whole.sending.get == PeerSending.closed && whole.refused.get == UNTIED && !whole.certain.get && eps.peerChats.peers()[1].paired);
    const fresh = eps.conversations.view(ConversationId(3), alexE, ReadOptions(limit: Nullable!long(1)));
    assert(fresh.sending.get == PeerSending.open && fresh.refused.isNull && fresh.certain.get);
    // Its manager gives up what waits for nobody; the chat with the second Zeta is not touched by that.
    assert(eps.peerChats.drop("zeta", null, null, eps.org.staff("boss").id) == 2 && eps.peerChats.peers()[0].waiting == 0
        && post(eps, "alex", 3, "And more for the second") == "Posted" && count(second, "messages") == hadMessages + 2);

    // ── two servers, each with a company called headcount ──
    // The same company ID, the same handles and the same staff numbers on both; and each has a conversation of its own already.
    auto linux = server("L", "https://linux.example", [hl]), pcs = server("P", null, [hp]);
    foreach (c; [hl, hp])
    {
        allow(c, true);
        assert(as(c, "outsider", "conv_open", Json(["members": Json([Json("boss")]), "message": Json("Ordinary local post")])) == "Opened C-1");
    }
    const alexL = hl.org.staff("alex").id, alexP = hp.org.staff("alex").id;
    assert(alexL == alexP && hl.context.id == hp.context.id && hl.uid != hp.uid);
    assert(collectExceptionMsg(open(hp, "@linux:alex")).canFind("is not paired"));
    // Asked for, with each side sure of the other, it is not yet given: Linux's manager has still to grant it.
    const offer = pcs.ask(hp.uid, BOSS, Party("L", hl.uid), OPERATIONS, OPERATIONS, "linux", repeat).request;
    linux.deliver(hl.uid, BOSS, pcs.carried(hp.uid, offer).record);
    pcs.check(hp.uid, BOSS, offer, pcs.list(hp.uid)[$ - 1].terms, linux.carried(hl.uid, offer).record, "https://linux.example");
    linux.check(hl.uid, BOSS, offer, linux.list(hl.uid)[$ - 1].terms, pcs.carried(hp.uid, offer).record, "");
    pcs.turn(hp.uid);
    assert(linux.list(hl.uid)[0].checked && collectExceptionMsg(open(hp, "@linux:alex")).canFind("is not paired") && collectExceptionMsg(open(hl, "@pc:alex")).canFind("is not paired"));
    assert(count(hl, "conversations") == 1 && count(hp, "conversations") == 1);
    assert(linux.grant(hl.uid, BOSS, offer, linux.list(hl.uid)[0].terms, "pc").state == "granted");
    clock += 16.seconds;
    pcs.turn(hp.uid);

    // The PC, which does the connecting, delivers at once. Each calls the other by the name it gave the pair.
    // While it is connecting nothing is said to be wrong: whoever asks in that moment is told the message waits, not that it failed.
    string during = "not asked";
    line.instead = (Ask ask) {
        during = pcs.named(hp.uid, "linux").get.trouble;
        line.instead = null;
        return line.send(ask);
    };
    assert(open(hp, "@linux:alex", "PRIVATE hello") == "Opened C-2" && !during.length);
    auto far = hl.conversations.view(ConversationId(2), alexL, ReadOptions(limit: Nullable!long(5)));
    assert(far.members == ["@alex", "@pc:alex"] && far.messages.length == 1 && far.messages[0].author == "@pc:alex" && far.messages[0].body == "PRIVATE hello");
    assert(lastNotice(hl).startsWith("@pc:alex in C-2:") && lastNotice(hl).canFind("references belong to pc"));
    // Linux waits to be asked: its reply goes the next time the PC connects.
    assert(post(hl, "alex", 2, "PRIVATE reply") == "Posted. Queued for delivery.");
    clock += 4.seconds;
    pcs.turn(hp.uid);
    auto near = hp.conversations.view(ConversationId(2), alexP, ReadOptions(limit: Nullable!long(5)));
    assert(near.members == ["@alex", "@linux:alex"] && near.messages.length == 2 && near.messages[1].author == "@linux:alex" && near.messages[0].author != near.messages[1].author
        && near.messages[1].body == "PRIVATE reply" && hl.peerChats.delivery(ConversationId(2)) == PeerDelivery.delivered);
    // The person over there has the same staff number as the one here, and is somebody else: known by the pair, not by the number.
    assert(hp.db.get("SELECT peer_staff FROM peer_chats")["peer_staff"] == alexP.value && hp.db.get("SELECT COUNT(*) n FROM messages WHERE conversation_id=2 AND author_id IS NULL")["n"] == 1);

    // Linux is away: what is written waits. Then an answer is lost after Linux took it: it is sent again, and Linux has it once and is told once.
    line.down = true;
    assert(post(hp, "alex", 2, "PRIVATE while away") == "Posted. Delivery failed. Serve will retry.");
    line.down = false;
    const messagesL = count(hl, "messages"), noticesL = count(hl, "notices");
    clock += 11.seconds;
    line.lose = "exchange";
    pcs.turn(hp.uid);
    assert(count(hl, "messages") == messagesL + 1 && count(hl, "notices") == noticesL + 1 && hp.peerChats.delivery(ConversationId(2)) == PeerDelivery.failed);
    clock += 11.seconds;
    pcs.turn(hp.uid);
    assert(count(hl, "messages") == messagesL + 1 && count(hl, "notices") == noticesL + 1 && hp.peerChats.delivery(ConversationId(2)) == PeerDelivery.delivered);
    // Leave to send is still the role's to give, on each server.
    allow(hp, false);
    assert(collectExceptionMsg(post(hp, "alex", 2, "no leave")) == "Your current role does not allow cross-company sends.");
    allow(hp, true);

    // Linux's manager ends the pair. Linux sends nothing more at once. The PC learns of it when it next connects, and sends nothing of what it has.
    assert(linux.end(hl.uid, BOSS, offer).state == "ended" && collectExceptionMsg(post(hl, "alex", 2, "more")) == APART);
    line.asked = null;
    assert(post(hp, "alex", 2, "PRIVATE after the end") == "Posted. Held: the two companies are not paired at present.");
    assert(line.asked.length == 1 && !line.asked[0].body.canFind("PRIVATE") && count(hl, "messages") == messagesL + 1 && count(hl, "notices") == noticesL + 1);
    assert(collectExceptionMsg(post(hp, "alex", 2, "more")) == APART);
    // Given anew, and asked for from the other side this time, the chat goes on and what was held arrives once.
    pcs.turn(hp.uid);
    assert(count(hl, "messages") == messagesL + 1 && hp.peerChats.delivery(ConversationId(2)) == PeerDelivery.held);
    give(linux, hl.uid, pcs, hp.uid, BOSS, "pc", "linux");
    clock += 16.seconds;
    pcs.turn(hp.uid);
    pcs.turn(hp.uid);
    assert(count(hl, "messages") == messagesL + 2 && count(hl, "notices") == noticesL + 2 && hp.peerChats.delivery(ConversationId(2)) == PeerDelivery.delivered);
    assert(post(hl, "alex", 2, "PRIVATE together again") == "Posted. Queued for delivery.");
}

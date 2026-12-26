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
    @doc("Local handles, or one @company:handle on this Serve for a private text chat. Agents need role permission to open and reply. Omit images, tags, about and collaboration_id for peer chats.") string[] members;
    @doc("Optional; an untitled chat is named after the people in it") Nullable!string title;
    @doc("Explicitly request one human collaboration alert for a new purpose-named 1:1. Supply a stable retry key; identical retries return the original chat, changed intent is refused. Dedup lasts while its event exists. Requires an active agent, one active human, title and opening message.")
    Nullable!string collaboration_id;
    @doc("What this conversation is meant to settle") Nullable!string agenda;
    @doc("Opening message") Nullable!string message;
    @doc(IMAGES) @optional ImageArg[] images;
    @doc(TAGS) @optional string[] tags;
    @doc(`References this concerns, e.g. ["T-12","kb:deploy-process"]`) @optional string[] about;
    @optional bool urgent;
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
    @optional bool urgent;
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

@tool("escalate", "Raise a question, concern or problem you cannot or should not resolve alone. Opens an urgent recorded discussion with your manager (default), the nearest human, or a named person, and notes it on the ticket. Do this as soon as things go sideways rather than guessing or pushing on.")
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

// Chats between two companies on one host, through the tools.
unittest
{
    import std.algorithm : canFind;
    import std.exception : collectExceptionMsg;
    import std.file : rmdirRecurse;
    import std.path : dirName;

    import core.time : seconds;
    import std.datetime : Clock, UTC;
    import std.uuid : randomUUID;

    import vibe.data.json : Json, parseJsonString;

    import headcount.company : Company, testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.conversations : ConversationPage, IndexMode, ReadOptions;
    import headcount.company.peerchats : PeerChats, PeerDelivery, REFUSED;
    import headcount.company.knowledgequery : KnowledgeQuery;
    import headcount.company.org : Hire;
    import headcount.db : now, tempDbPath, timestamp;
    import headcount.tools : allTools, Caller;

    // Two companies on one host, each with an agent called alex, a person and a bystander.
    Company[string] running;
    Company set(string id)
    {
        auto c = testCompany();
        c.db.context = new CompanyContext(dirName(tempDbPath("peer-" ~ id)), id);
        c.testPosition("worker", "Worker");
        c.org.hire(Hire(handle: "boss", kind: StaffKind.human));
        c.org.hire(Hire(handle: "alex", kind: StaffKind.agent, position: "worker"));
        c.org.hire(Hire(handle: "outsider", kind: StaffKind.agent));
        running[id] = c;
        return c;
    }

    auto alpha = set("alpha"), beta = set("beta");
    scope (exit)
        foreach (c; [alpha, beta])
        {
            const home = c.context.home;
            c.close();
            rmdirRecurse(home);
        }
    bool cut; // the host cannot reach the other company
    foreach (c; [alpha, beta])
        (Company me) {
            me.peerChats.route = (string id) => cut || id == me.context.id ? null : running.get(id, null);
        }(c);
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

    // An ordinary chat in beta first, so the two sides number their conversations differently.
    assert(as(beta, "outsider", "conv_open", Json(["members": Json([Json("boss")]), "message": Json("Ordinary local post")])) == "Opened C-1");

    // An agent needs its role's leave; the address must name someone a company on this host has.
    assert(collectExceptionMsg(open(alpha, "@beta:alex")) == "Your current role does not allow cross-company sends.");
    allow(alpha, true);
    assert(collectExceptionMsg(open(alpha, "@gamma:alex")) == "Cross-company recipient unavailable.");
    assert(collectExceptionMsg(open(alpha, "@beta:nobody")) == "Cross-company recipient unavailable.");
    assert(collectExceptionMsg(open(alpha, "@alpha:boss")) == "Use a plain @handle in your own company.");
    assert(collectExceptionMsg(as(alpha, "alex", "conv_open", Json(["members": Json([Json("@beta:alex")]), "tags": Json([Json("x")]), "message": Json("hi")])))
        == "Use one @company:handle with text only. Peer chats do not accept tags, links or collaboration alerts.");
    assert(alpha.db.get("SELECT COUNT(*) n FROM conversations")["n"] == 0);

    // Opened and delivered at once: each side has its own conversation and message numbers, and the other is told.
    assert(open(alpha, "@beta:alex") == "Opened C-1");
    const alexB = beta.org.staff("alex").id, alexA = alpha.org.staff("alex").id;
    auto there = beta.conversations.view(ConversationId(2), alexB, ReadOptions(limit: Nullable!long(5)));
    assert(there.title == "Privatetopic" && there.members == ["@alex", "@alpha:alex"] && there.cross_company.get && there.delivery.get == PeerDelivery.delivered);
    assert(there.messages.length == 1 && there.messages[0].author == "@alpha:alex" && there.messages[0].body == "Hiddenpayload hello");
    auto told = beta.db.get("SELECT n.body, n.staff_id, e.type, e.summary FROM notices n JOIN events e ON e.id=n.event_id ORDER BY n.id DESC LIMIT 1");
    assert(told["staff_id"] == alexB.value && told["type"] == "message.posted" && told["summary"] == "Cross-company chat"
        && told["body"] == "@alpha:alex in C-2:" ~ there.messages[0].id.to!string ~ " (cross-company, references belong to alpha): Hiddenpayload hello");
    auto inbox = beta.events.inbox(alexB);
    assert(inbox[0].cross_company && inbox[0].origin == beta.refer(ConversationId(2)));
    assert(alpha.db.get("SELECT COUNT(*) n FROM peer_chat_outbox")["n"] == 0 && beta.db.get("SELECT COUNT(*) n FROM peer_chat_received")["n"] == 1);

    // The reply needs leave on its own side, and comes back under the other company's name.
    assert(collectExceptionMsg(post(beta, "alex", 2, "no leave")) == "Your current role does not allow cross-company sends.");
    allow(beta, true);
    assert(post(beta, "alex", 2, "Reply") == "Posted");
    auto here = alpha.conversations.view(ConversationId(1), alexA, ReadOptions(limit: Nullable!long(5)));
    assert(here.messages.length == 2 && here.messages[1].author == "@beta:alex" && here.messages[1].body == "Reply" && here.members == ["@alex", "@beta:alex"]);
    assert(collectExceptionMsg(as(beta, "alex", "conv_post", Json(["conversation": Json(2), "message": Json(""), "images": Json([Json(["data": Json("AAAA")])])])))
        == "Peer chats support text only.");
    assert(collectExceptionMsg(post(beta, "alex", 2, "  ")) == "A peer message needs text.");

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

    // While the other company cannot be reached a message waits, in order, and a reply the other way waits for it.
    cut = true;
    assert(collectExceptionMsg(post(alpha, "alex", 1, "unreachable")) == "Cross-company recipient unavailable.");
    cut = false;
    beta.db.run("UPDATE staff SET handle='alexander' WHERE handle='alex'"); // the person written to is no longer who they were
    assert(post(alpha, "alex", 1, "oldest") == "Posted. Delivery failed. Serve will retry.");
    assert(alpha.peerChats.delivery(ConversationId(1)) == PeerDelivery.failed);
    beta.db.run("UPDATE staff SET handle='alex' WHERE handle='alexander'");
    assert(collectExceptionMsg(post(beta, "alex", 2, "out of order")) == "An incoming message is still in transit. Try your reply again after delivery.");
    assert(post(alpha, "alex", 1, "newest") == "Posted. Delivery failed. Serve will retry.");
    alpha.db.run("UPDATE peer_chat_outbox SET retry_at='2000-01-01T00:00:00.000Z'");
    alpha.peerChats.drain(); // one chat's messages go one at a time, oldest first
    alpha.peerChats.drain();
    there = beta.conversations.view(ConversationId(2), alexB, ReadOptions(limit: Nullable!long(2)));
    assert(there.messages[0].body == "oldest" && there.messages[1].body == "newest" && alpha.peerChats.delivery(ConversationId(1)) == PeerDelivery.delivered);

    // A delivery whose acknowledgement was lost is not written twice.
    const before = beta.db.get("SELECT COUNT(*) n FROM messages")["n"].get!long;
    const again = beta.db.get("SELECT delivery FROM peer_chat_received ORDER BY rowid DESC LIMIT 1")["delivery"].get!string;
    alpha.db.run("INSERT INTO peer_chat_outbox (delivery,conversation_id,message_id,opening,urgent) VALUES (?,1,NULL,0,0)", again);
    alpha.peerChats.drain();
    assert(beta.db.get("SELECT COUNT(*) n FROM messages")["n"] == before && alpha.db.get("SELECT COUNT(*) n FROM peer_chat_outbox")["n"] == 0);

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
}

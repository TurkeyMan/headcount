/// Tools for what happens in the company: watches, announcements, the inbox and the activity feed.
module headcount.tools.events;

import std.algorithm : map;
import std.array : array;
import std.typecons : Nullable;

import headcount.company.events : Broadcast, BroadcastDelivery, EventLine, InboxOptions, Notice, Subscription, Watch;
import headcount.company.types;
import headcount.tools : Caller, doc, optional, RefArg, tool;

alias thisModule = headcount.tools.events;

struct Subscribe
{
    Watch target_type;
    string target;
    @doc("Project filter for event_type only, e.g. P:server") Nullable!string project;
    @doc("Exact ticket.created watches only. True matches tickets filed without an assignee.") @optional bool unassigned_only;
}

@tool("subscribe", `Get notices automatically when something happens. target_type: ticket (T-12), conversation (C-5), kb_article (kb:slug), project (P:slug), tag (any record carrying it, e.g. a knowledge topic), staff (anything a person does), event_type (e.g. "ticket.status", "kb.*"), forge_repo (owner/repo of a GitHub repository linked to a project you can read: new issues, issue comments and issue edits). Add project to an event_type watch to match only that project. Set unassigned_only on an exact ticket.created watch to match only tickets filed without an assignee. Ownership, assignment and conversation membership already provide automatic notices.`)
string subscribe(ref Caller c, Subscribe a)
{
    if (a.target_type == Watch.forgeRepo)
    {
        if (!a.project.isNull || a.unassigned_only) fail("project and unassigned_only are not available for forge_repo subscriptions.");
        return c.company.forgeFeed.watch(c.staff, c.session, a.target);
    }
    return c.company.events.subscribe(c.staff, a.target_type, a.target, a.project.get(null), a.unassigned_only);
}

struct Unsubscribe
{
    long id;
}

@tool("unsubscribe", "Remove a subscription by its id (see subscriptions).")
string unsubscribe(ref Caller c, Unsubscribe a)
{
    c.company.events.unsubscribe(c.staff, SubscriptionId(a.id));
    return "Unsubscribed";
}

@tool("subscriptions", "Your current subscriptions.")
Subscription[] subscriptions(ref Caller c)
{
    return c.company.events.subscriptions(c.staff);
}

struct BroadcastNotice
{
    string message;
    @doc(`Mix @handle, #T-123 (ticket watchers), and @[role-slug], e.g. ["@riley", "#T-158", "@[coder]"]`) string[] recipients;
    @doc("Optional related ticket. Does not add its watchers to the audience.") Nullable!RefArg ticket;
    @doc("next_turn (default): Inbox reminder, no wake. wake_related_idle: wake idle agents working on the linked ticket or who opted in. wake_all_idle: wake every addressed agent with an active idle session.")
    Nullable!BroadcastDelivery delivery;
}

struct Broadcasted
{
    long recipients;
}

@tool("broadcast_notice", "Send one short announcement to staff. Combine named handles, positions, and explicit watchers of a ticket. Each recipient gets one copy. Creates no conversation and expects no reply. Choose delivery based on who needs to see it now; announcements never interrupt or start sessions.")
Broadcasted broadcastNotice(ref Caller c, BroadcastNotice a)
{
    import std.regex : ctRegex, matchFirst;
    import std.string : strip;

    const message = a.message.strip;
    if (!message.length) fail("Bad arguments for broadcast_notice: message: Too small: expected string to have >=1 characters");
    if (message.jsLength > 500) fail("Bad arguments for broadcast_notice: message: Too big: expected string to have <=500 characters");
    if (!a.recipients.length) fail("Bad arguments for broadcast_notice: recipients: Too small: expected array to have >=1 items");
    if (!a.ticket.isNull && a.ticket.get.text.strip.matchFirst(ctRegex!(`^(?:T-)?[0-9]+$`, "i")).empty) fail("Bad arguments for broadcast_notice: ticket: Invalid string: must match pattern /^(?:T-)?[0-9]+$/i");
    Broadcast p = {by: c.staff, message: message, recipients: a.recipients, ticket: a.ticket.isNull ? Nullable!TicketId.init : Nullable!TicketId(TicketId(a.ticket.get.id)),
        delivery: a.delivery.get(BroadcastDelivery.nextTurn)};
    return Broadcasted(c.company.events.broadcast(p));
}

struct BroadcastWake
{
    @doc("Omit to read the current setting") Nullable!bool enabled;
}

struct Enabled
{
    bool enabled;
}

@tool("broadcast_wake", "Read or change your own persistent opt-in to wake your current idle session for announcements sent with wake_related_idle even if you are on another ticket. Default is off.")
Enabled broadcastWake(ref Caller c, BroadcastWake a)
{
    return Enabled(a.enabled.isNull ? c.company.org.staff(c.staff).broadcast_wake != 0 : c.company.events.setBroadcastWake(c.staff, a.enabled.get));
}

struct Inbox
{
    @optional bool include_read;
    Nullable!long limit;
    @optional bool mark_read;
    @doc("Only announcements. With mark_read, mark only the returned announcements read.") @optional bool broadcasts_only;
}

@tool("inbox", "Your notices. Broadcast notices are awareness only and need no acknowledgement or reply.")
Notice[] inbox(ref Caller c, Inbox a)
{
    InboxOptions options = {include_read: a.include_read, broadcasts_only: a.broadcasts_only};
    if (!a.limit.isNull) options.limit = a.limit.get;
    auto notices = c.company.events.inbox(c.staff, options);
    if (a.mark_read)
    {
        // Every unread notice, or only the announcements that were returned. With none returned there is nothing to mark.
        if (!a.broadcasts_only) c.company.events.markRead(c.staff);
        else if (notices.length) c.company.events.markRead(c.staff, notices.map!(n => n.id).array);
    }
    return notices;
}

struct EventsRecent
{
    Nullable!string type;
    Nullable!long limit;
}

@tool("events_recent", `The organisation-wide activity feed, newest first. Filter by type, e.g. "ticket.*".`)
EventLine[] eventsRecent(ref Caller c, EventsRecent a)
{
    return c.company.events.recent(a.limit.get(30), a.type.get(null));
}

unittest
{
    import std.exception : collectExceptionMsg;

    import vibe.data.json : Json;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;
    import headcount.tools : allTools;

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id, ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    auto tools = allTools();
    auto asManu = Caller(company, manu), asAda = Caller(company, ada);
    string text(ref Caller c, string name, Json args) => tools.call(c, name, args).text;

    // A watch on a ticket brings its changes to the inbox.
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Write the store"));
    assert(text(asAda, "subscribe", Json(["target_type": Json("ticket"), "target": Json("T-1")])).length);
    auto watches = tools.call(asAda, "subscriptions").value;
    assert(watches.length == 1);
    company.tickets.note(ticket, manu, "Rows are read by name");
    assert(collectExceptionMsg(text(asAda, "subscribe", Json(["target_type": Json("forge_repo"), "target": Json("acme/app"), "project": Json("P:x")])))
        == "project and unassigned_only are not available for forge_repo subscriptions.");
    assert(collectExceptionMsg(text(asAda, "subscribe", Json(["target_type": Json("planet"), "target": Json("x")]))).length);
    assert(text(asAda, "unsubscribe", Json(["id": watches[0]["id"]])) == "Unsubscribed" && tools.call(asAda, "subscriptions").value.length == 0);

    // An announcement reaches each person once; reading marks only what was asked.
    assert(tools.call(asManu, "broadcast_notice", Json(["message": Json(" Runner down "), "recipients": Json([Json("@ada"), Json("@ada")])])).value["recipients"] == 1);
    assert(collectExceptionMsg(text(asManu, "broadcast_notice", Json(["message": Json("  "), "recipients": Json([Json("@ada")])])))
        == "Bad arguments for broadcast_notice: message: Too small: expected string to have >=1 characters");
    assert(collectExceptionMsg(text(asManu, "broadcast_notice", Json(["message": Json("x"), "recipients": Json.emptyArray])))
        == "Bad arguments for broadcast_notice: recipients: Too small: expected array to have >=1 items");
    const unread = tools.call(asAda, "inbox", Json.emptyObject).value.length;
    assert(unread >= 1);
    assert(tools.call(asAda, "inbox", Json(["broadcasts_only": Json(true), "mark_read": Json(true)])).value.length == 1);
    assert(tools.call(asAda, "inbox", Json.emptyObject).value.length == unread - 1);
    tools.call(asAda, "inbox", Json(["mark_read": Json(true)]));
    assert(tools.call(asAda, "inbox", Json.emptyObject).value.length == 0 && tools.call(asAda, "inbox", Json(["include_read": Json(true)])).value.length == unread);

    // The wake opt-in is read, then set.
    assert(tools.call(asAda, "broadcast_wake", Json.emptyObject).value["enabled"] == false);
    assert(tools.call(asAda, "broadcast_wake", Json(["enabled": Json(true)])).value["enabled"] == true && tools.call(asAda, "broadcast_wake").value["enabled"] == true);

    // The feed, whole and by family.
    assert(tools.call(asManu, "events_recent", Json(["type": Json("ticket.*")])).value.length >= 1);
    assert(tools.call(asManu, "events_recent", Json(["limit": Json(1)])).value.length == 1);
}

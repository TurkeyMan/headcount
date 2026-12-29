/// Tools for projects, milestones and ticket templates, and for the views of the organisation and of where work stands.
module headcount.tools.projects;

import std.typecons : Nullable;

import headcount.company.presence : REST_CATEGORIES, Stopping, Stoppages;
import headcount.company.projects : DefineProject, DefineTemplate, MilestoneStatus, SetMilestone, Template, TemplateItem;
import headcount.company.activity : Progress;
import headcount.company.tickets : StatusUpdate;
import headcount.company.types;
import headcount.tools : Caller, doc, optional, RefArg, requireManager, tool;

alias thisModule = headcount.tools.projects;

@tool("org_chart", "The position hierarchy with current occupants. Use @[role-slug] to address a role in an announcement.")
string orgChart(ref Caller c)
{
    return c.company.org.chart();
}

@tool("template_list", "Ticket templates: reusable brief skeletons with default tags and checklist items.")
Template[] templateList(ref Caller c)
{
    return c.company.projects.templates();
}

struct TemplateDefine
{
    string slug;
    Nullable!string name;
    Nullable!TicketKind kind;
    Nullable!string brief;
    @doc("Relevance tags, lowercase (shared vocabulary across KB, conversations, tickets; see tags_list)") Nullable!(string[]) tags;
    @doc("Initial items: scope (what is in), risk, consideration, check (completion checklist). One terse line each.") Nullable!(TemplateItem[]) items;
}

@tool("template_define", "Create or update a ticket template. Requires management rights.")
string templateDefine(ref Caller c, TemplateDefine a)
{
    requireManager(c);
    return "Template " ~ c.company.projects.defineTemplate(DefineTemplate(a.slug, a.name, a.brief, a.kind, a.tags, a.items)) ~ " saved";
}

@tool("project_list", "All projects with health and their one-line current state.")
string[] projectList(ref Caller c)
{
    return c.company.projects.list();
}

struct ProjectStatusArgs
{
    @doc("P:slug") string project;
}

@tool("project_status", "At-a-glance view of a project: health, where it is at, milestones with progress, scope and risk items, open tickets by due date.")
string projectStatus(ref Caller c, ProjectStatusArgs a)
{
    return c.company.tickets.renderProject(a.project);
}

struct ProjectDefine
{
    string slug;
    Nullable!string name, description, lead;
    @doc("One line: where the project is at") Nullable!string now;
    Nullable!Health health;
    Nullable!ProjectStatus status;
    @doc("Who merges its pull requests, if a manager: told of their sign-offs at once. Empty clears it. Grants no rights.") Nullable!string merger;
}

@tool("project_define", "Create a project, or update its at-a-glance state. Project managers keep `now` (one line) and `health` current. Use item_add with on \"P:slug\" for project-level scope and risks, and a KB article (linked with link_add) for a durable charter. Status lives in now, health and items, not in KB articles.")
string projectDefine(ref Caller c, ProjectDefine a)
{
    return c.company.tickets.renderProject(c.company.projects.define(DefineProject(c.staff, a.slug, a.name, a.description, a.lead, a.now, a.health, a.status, a.merger)).slug);
}

struct MilestoneSet
{
    string project;
    Nullable!long id;
    Nullable!string title;
    @doc("ISO date") Nullable!string due_at;
    Nullable!MilestoneStatus status;
}

@tool("milestone_set", "Add a milestone to a project (omit id), or update one (title, due date, status).")
string milestoneSet(ref Caller c, MilestoneSet a)
{
    return c.company.projects.setMilestone(SetMilestone(c.staff, a.project, MilestoneId(a.id.get(0)), a.title, a.due_at, a.status));
}

struct StatusUpdateArgs
{
    @doc("One concise factual line, max 240 characters") string text;
    @doc("Your currently assigned open ticket; defaults to a still-authorized current session ticket") Nullable!RefArg ticket;
}

@tool("status_update", "When work starts or changes, tell a manager what you are doing in one plain line. Aim for under 100 characters. Skip repeats, IDs, secrets and private chat text. Does not change ticket now/status/log or replace rest_note. Identical immediate repeats within 60 seconds return recorded=false; explicit subscribers may receive notices.")
auto statusUpdate(ref Caller c, StatusUpdateArgs a)
{
    StatusUpdate p = {by: c.staff, session_id: c.session ? Nullable!SessionId(c.session) : Nullable!SessionId.init,
        ticket_id: a.ticket.isNull ? Nullable!TicketId.init : Nullable!TicketId(TicketId(a.ticket.get.id)), text: a.text};
    return c.company.tickets.statusUpdate(p);
}

@tool("stoppages", "Where work is stopped: blocked tickets with the reason and who can resolve it, agents idle with no reason after a nudge, and counts of stoppage reasons (rest notes) over the last 7 days, each Monday UTC week and all time, plus other reasons to assess future categories.")
Stoppages stoppages(ref Caller c)
{
    return c.company.presence.stoppages();
}

enum RestCategory : string
{
    waiting = "waiting",
    blocked = "blocked",
    needsHuman = "needs-human",
    done = "done",
    other = "other",
}

struct RestNote
{
    RestCategory category;
    @doc("One line: why. Required for blocked, needs-human and other") Nullable!string reason;
    @doc("Who or what you wait on: @handle, D-n, T-n or C-n. Required for waiting (@handle, review T-n or decision D-n); for blocked, who can resolve it (@handle)") Nullable!string on;
    @doc("Which of your tickets this is about, if you are assigned several; default your session's ticket") Nullable!RefArg ticket;
}

private string restCategories()
{
    string text;
    foreach (i, c; REST_CATEGORIES) text ~= (i ? "; " : "") ~ c[0] ~ " (" ~ c[1] ~ ")";
    return text;
}

@tool("rest_note", "When stopping with work open, say what you need next in plain words. Aim for under 100 characters including the waiting prefix. Leave progress reports and IDs out of the reason. This updates your waiting card and stops nudges. Categories: " ~ restCategories() ~ ".")
string restNote(ref Caller c, RestNote a)
{
    Stopping p = {by: c.staff, session: c.session, category: cast(string) a.category, reason: a.reason.get(null), on: a.on.get(null),
        ticket: a.ticket.isNull ? TicketId.init : TicketId(a.ticket.get.id)};
    return c.company.presence.rest(p);
}

unittest
{
    import std.algorithm : canFind;
    import std.exception : collectExceptionMsg;

    import vibe.data.json : Json;

    import headcount.company : testCompany, testPosition;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;
    import headcount.tools : allTools;

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id, ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    testPosition(company, "coder", "Coder");
    company.org.seat(ada, "coder");
    auto tools = allTools();
    auto asManu = Caller(company, manu), asAda = Caller(company, ada);
    string text(ref Caller c, string name, Json args = Json.undefined) => tools.call(c, name, args).text;

    assert(text(asManu, "org_chart").canFind("coder") && text(asManu, "org_chart").canFind("@ada"));

    // A project with a milestone, shown and listed.
    const shown = text(asManu, "project_define", Json(["slug": Json("server"), "name": Json("Server"), "now": Json("Store first"), "health": Json("amber")]));
    assert(shown.canFind("Server") && shown.canFind("Store first") && shown.canFind("amber"));
    assert(text(asManu, "milestone_set", Json(["project": Json("P:server"), "title": Json("Reads work")])).length);
    assert(text(asManu, "project_status", Json(["project": Json("P:server")])).canFind("Reads work"));
    assert(tools.call(asManu, "project_list").value.length == 1 && tools.call(asManu, "project_list").value[0].get!string.canFind("server"));
    assert(collectExceptionMsg(text(asManu, "project_define", Json(["slug": Json("x"), "health": Json("blue")])))
        == "Bad arguments for project_define: health: Invalid option: expected one of \"green\"|\"amber\"|\"red\"");

    // Templates are a manager's to define.
    assert(collectExceptionMsg(text(asAda, "template_define", Json(["slug": Json("bug")]))) == "Your position does not carry management rights for this. Ask your manager.");
    assert(text(asManu, "template_define", Json(["slug": Json("bug"), "name": Json("Bug"), "kind": Json("issue"), "items": Json([Json(["kind": Json("check"), "text": Json("Repro recorded")])])]))
        == "Template bug saved");
    auto templates = tools.call(asAda, "template_list").value;
    assert(templates.length == 1 && templates[0]["slug"] == "bug" && templates[0]["items"][0]["text"] == "Repro recorded");

    // Progress on an assigned ticket; an immediate repeat is not recorded twice.
    company.tickets.create(CreateTicket(by: manu, title: "Write the store", assignee: "ada"));
    auto first = tools.call(asAda, "status_update", Json(["text": Json("Reading rows"), "ticket": Json("T-1")])).value;
    assert(first["recorded"] == true && tools.call(asAda, "status_update", Json(["text": Json("Reading rows"), "ticket": Json("T-1")])).value["recorded"] == false);

    // A reason for stopping: waiting names whom, blocked blocks the ticket in progress and tells its owner.
    assert(text(asAda, "rest_note", Json(["category": Json("done")])) == "Rest note recorded: done. Now end your turn.");
    assert(collectExceptionMsg(text(asAda, "rest_note", Json(["category": Json("waiting")]))) == "waiting needs `on`: name an agent (@handle), review ticket (T-n) or decision (D-n)");
    assert(text(asAda, "rest_note", Json(["category": Json("waiting"), "on": Json("manu")])) == "Rest note recorded: waiting on @manu. Now end your turn.");
    assert(collectExceptionMsg(text(asAda, "rest_note", Json(["category": Json("blocked"), "on": Json("@manu")]))) == "blocked needs a reason: say what blocks you");
    company.db.run("UPDATE tickets SET status='in_progress' WHERE id=1");
    assert(text(asAda, "rest_note", Json(["category": Json("blocked"), "on": Json("@manu"), "reason": Json("no  access to the repo")]))
        == "Rest note recorded: blocked on @manu: no access to the repo. T-1 is now blocked and its owner has been told; set it back to in_progress yourself when you can go on. Now end your turn.");
    assert(company.tickets.get(TicketId(1)).status == TicketStatus.blocked && company.tickets.get(TicketId(1)).now == "Blocked: no access to the repo (can resolve: @manu)");
    assert(text(asAda, "rest_note", Json(["category": Json("needs-human"), "reason": Json("sign in")])).canFind("You have no open assistance request"));

    assert(tools.call(asManu, "stoppages").value.type == Json.Type.object);
}

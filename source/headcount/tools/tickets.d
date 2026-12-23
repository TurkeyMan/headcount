/// Tools for tickets: filing, reading and changing them, their items, their code references and the links between records.
module headcount.tools.tickets;

import std.algorithm : map;
import std.array : array;
import std.conv : to;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.company.coderefs : CodeRef, CodeTarget, CodeTargetPatch;
import headcount.company.projects : TemplateItem;
import headcount.company.evidence : CommandResult;
import headcount.company.finalisation : ArtifactInput, PlanInput, StepInput;
import headcount.company.tickets : AddItem, CreateTicket, ItemPatch, TicketPatch, TicketQuery;
import headcount.company.types;
import headcount.tools : Caller, doc, optional, Output, Picture, RefArg, tool;
import headcount.tools.conversations : ImageArg, readImages = read;

alias thisModule = headcount.tools.tickets;

private enum TAGS = "Relevance tags, lowercase (shared vocabulary across KB, conversations, tickets; see tags_list)";
private enum LABEL = `Short label of 1–2 words (max 24 chars), e.g. "back-nav": shown as "T-n label" wherever the ticket appears beside a person. Without one the UI trims the title.`;
private enum ISSUE_URL = "GitHub issue URL on a repository linked to this ticket project. Empty clears the link.";

struct LinkAdd
{
    string from, to;
    Nullable!string note;
}

@tool("link_add", "Cross-reference two records, e.g. a ticket and the conversation or article that explains it. References: T-12, C-5, kb:slug, P:slug, V-3.")
string linkAdd(ref Caller c, LinkAdd a)
{
    return c.company.links.link(a.from, a.to, c.staff, a.note.get(null));
}

// Say when a new ticket's project came from the filer's role, so that an agent sees it and can correct it.
private string roleProjectNote(ref Caller c, TicketId id, bool defaulted, string lead = null)
{
    const project = c.company.tickets.get(id).project_id;
    if (!defaulted || project.isNull || project != c.company.tickets.roleProjectOf(c.staff, c.session)) return "";
    const line = "project: P:" ~ c.company.projects.get(project.get).slug ~ " (from role)";
    return lead.length ? lead ~ "(" ~ line ~ ")" : line ~ "\n";
}

private bool hasProject(ref Caller c, TicketId id) => id && !c.company.tickets.get(id).project_id.isNull;

private void checkIssueUrl(string tool, Nullable!string url)
{
    if (url.get("").length > 280) fail("Bad arguments for " ~ tool ~ ": issue_url: Too big: expected string to have <=280 characters");
}

struct TicketCreate
{
    @doc("One terse line") string title;
    @doc(LABEL) Nullable!string label;
    Nullable!TicketKind kind;
    @doc("What is wanted and what done looks like") Nullable!string brief;
    @doc("Template slug (see template_list): supplies brief skeleton, tags and checklist") Nullable!string template_;
    @doc("Initial items: scope (what is in), risk, consideration, check (completion checklist). One terse line each.") @optional TemplateItem[] items;
    @doc("Responsible manager; defaults to you") Nullable!string owner;
    Nullable!string assignee, project;
    Nullable!long milestone;
    @doc("Parent ticket, e.g. T-3") Nullable!RefArg parent;
    Nullable!Priority priority;
    @doc("ISO date") Nullable!string due_at;
    @doc(TAGS) @optional string[] tags;
    @doc("Absolute directories outside the session home the assignee may modify (e.g. a repo checkout)") Nullable!(string[]) workdirs;
    @doc("ticket") @optional RefArg[] depends_on;
    @doc(ISSUE_URL) Nullable!string issue_url;
}

@tool("ticket_create", "Create a ticket: a task, an epic (whose scope items are sub-tickets), or an issue. Give it a 1–2 word label. State scope, key risks and considerations as items rather than prose. Use parent to create a sub-ticket of an epic; it appears on the parent as a scope item that follows its status.")
string ticketCreate(ref Caller c, TicketCreate a)
{
    checkIssueUrl("ticket_create", a.issue_url);
    const parent = a.parent.isNull ? TicketId.init : TicketId(a.parent.get.id);
    CreateTicket p = {
        by: c.staff, title: a.title, label: a.label.get(null), kind: a.kind, brief: a.brief, template_: a.template_.get(null), owner: a.owner.get(null),
        assignee: a.assignee.get(null), project: a.project.get(null), milestone: MilestoneId(a.milestone.get(0)), parent: parent,
        priority: a.priority.get(Priority.normal), due_at: a.due_at, tags: a.tags, workdirs: a.workdirs, depends_on: a.depends_on.map!(d => TicketId(d.id)).array,
        items: a.items, session: c.session, issue_url: a.issue_url.get(null),
    };
    const id = c.company.tickets.create(p);
    return roleProjectNote(c, id, !a.project.get("").length && !hasProject(c, parent)) ~ c.company.tickets.render(id, 0);
}

struct IssueFile
{
    @doc("One terse line") string title;
    @doc(LABEL) Nullable!string label;
    @doc("Enough for someone else to act on it") Nullable!string detail;
    Nullable!Priority priority;
    Nullable!string project;
    @doc(TAGS) @optional string[] tags;
    @doc("Ticket you were working when you found it") Nullable!RefArg found_in;
}

@tool("issue_file", "File something outside your current charter so it is not lost: a bug you noticed, a todo, future work. It lands in the backlog for triage; you carry on with your own task. Cheap: use it freely instead of expanding your scope or leaving a note nobody will find.")
string issueFile(ref Caller c, IssueFile a)
{
    TicketId origin;
    if (!a.found_in.isNull) origin = TicketId(a.found_in.get.id);
    else if (c.session)
    {
        import vibe.data.json : Json;

        import headcount.db : found;

        auto at = c.company.db.get("SELECT ticket_id FROM sessions WHERE id=?", c.session);
        if (at.found && at["ticket_id"].type == Json.Type.int_) origin = TicketId(at["ticket_id"].get!long);
    }
    CreateTicket p = {
        by: c.staff, kind: Nullable!TicketKind(TicketKind.issue), title: a.title, label: a.label.get(null), brief: a.detail, priority: a.priority.get(Priority.normal),
        project: a.project.get(null), tags: a.tags, origin_ticket: origin, origin_session: c.session,
    };
    const id = c.company.tickets.create(p);
    return "Filed T-" ~ id.to!string ~ " in the backlog" ~ roleProjectNote(c, id, !a.project.get("").length && !hasProject(c, origin), " ");
}

struct TicketGet
{
    @doc("e.g. T-12") RefArg ticket;
    @doc("How many log lines (default 8)") Nullable!long log;
}

@tool("ticket_get", "The at-a-glance state of a ticket: header, where it is right now, scope/risk/consideration/checklist items (struck ones shown crossed out with why), links, and recent log.")
string ticketGet(ref Caller c, TicketGet a)
{
    return c.company.tickets.render(TicketId(a.ticket.id), a.log.get(8));
}

struct TicketList
{
    @doc("Assigned to you") @optional bool mine;
    @doc("You are the responsible owner") @optional bool owned;
    Nullable!TicketKind kind;
    Nullable!TicketStatus status;
    Nullable!string assignee, project;
    @optional bool unassigned;
    Nullable!string query;
    @doc(TAGS) @optional string[] tags;
    @optional bool include_closed;
    Nullable!long limit;
}

@tool("ticket_list", "List tickets, soonest due and highest priority first. With no filters, lists everything open.")
string[] ticketList(ref Caller c, TicketList a)
{
    const me = c.company.org.staff(c.staff).handle;
    TicketQuery q = {
        status: a.status, kind: a.kind, assignee: a.mine ? me : a.assignee.get(null), owner: a.owned ? me : null, project: a.project.get(null), tags: a.tags,
        open_only: !a.include_closed && a.status.isNull, unassigned: a.unassigned, query: a.query.get(null),
    };
    if (!a.limit.isNull) q.limit = a.limit.get;
    return c.company.tickets.list(q);
}

struct TicketUpdate
{
    @doc("e.g. T-12") RefArg ticket;
    @doc("One line: where it is at right now") Nullable!string now;
    Nullable!TicketStatus status;
    @doc("Outcome and where the deliverable is (branch, PR, vault item, files)") Nullable!string result;
    Nullable!string title;
    @doc(`Short label of 1–2 words (max 24 chars) shown beside people in the UI; "" clears it`) Nullable!string label;
    Nullable!string brief;
    @doc("e.g. promote an issue to a task") Nullable!TicketKind kind;
    Nullable!Priority priority;
    Nullable!string due_at, owner;
    @doc(`Handle, or "" to unassign`) Nullable!string assignee;
    Nullable!string project;
    Nullable!long milestone;
    @doc(TAGS) Nullable!(string[]) tags;
    Nullable!(string[]) workdirs;
    @doc("ticket") @optional RefArg[] add_depends_on;
    @doc(ISSUE_URL) Nullable!string issue_url;
}

@tool("ticket_update", "Change a ticket. Keep `now` current: one line saying where the work is at this moment (it is overwritten, not appended). Use review_request for independent review or ticket_sign_off when review is unnecessary. Approval moves the ticket to signed_off. The owner or a manager records done after landing.")
string ticketUpdate(ref Caller c, TicketUpdate a)
{
    import headcount.company.tickets : Signoff;

    checkIssueUrl("ticket_update", a.issue_url);
    TicketPatch patch = {
        status: a.status, kind: a.kind, priority: a.priority, title: a.title, label: a.label, brief: a.brief, due_at: a.due_at, owner: a.owner, assignee: a.assignee,
        now: a.now, result: a.result, workdirs: a.workdirs, tags: a.tags, add_depends_on: a.add_depends_on.map!(d => TicketId(d.id)).array, project: a.project,
        milestone: a.milestone.isNull ? Nullable!MilestoneId.init : Nullable!MilestoneId(MilestoneId(a.milestone.get)), issue_url: a.issue_url,
    };
    return c.company.tickets.update(TicketId(a.ticket.id), c.staff, patch, Nullable!Signoff.init, c.session);
}

private enum REPO_URL = "Credential-free HTTPS repository identity; distinct from checkout path", LOCAL_PATH = "Absolute local checkout location; does not grant access or establish remote identity",
    BRANCH = "Declared branch/ref, preferably full refs/heads/...", BASE_REF = "Intended landing/base ref; no default inferred", PR_URL = "Credential-free HTTPS PR pointer, not proof of merge";

private void positive(string tool, string name, long n)
{
    if (n <= 0) fail("Bad arguments for " ~ tool ~ ": " ~ name ~ ": Too small: expected number to be >0");
}

struct CodeRefAdd
{
    @doc("T-12") RefArg ticket;
    @doc(REPO_URL) Change!string repo_url;
    @doc(LOCAL_PATH) Change!string local_path;
    @doc(BRANCH) Change!string branch;
    @doc(BASE_REF) Change!string base_ref;
    @doc(PR_URL) Change!string pr_url;
    Change!string title;
}

@tool("code_ref_add", "Add a declared code pointer to a ticket. Give repository URL or local checkout path, and branch or PR URL. Add separate rows for multiple PRs; do not assume they share a branch. Assignee, owner or manager only. No fetch or merge verification.")
CodeRef codeRefAdd(ref Caller c, CodeRefAdd a)
{
    return c.company.codeRefs.add(TicketId(a.ticket.id), c.staff, CodeTarget(a.repo_url.value, a.local_path.value, a.branch.value, a.base_ref.value, a.pr_url.value, a.title.value));
}

struct CodeRefUpdate
{
    @doc("T-12") RefArg ticket;
    long reference, version_;
    @doc(REPO_URL) Change!string repo_url;
    @doc(LOCAL_PATH) Change!string local_path;
    @doc(BRANCH) Change!string branch;
    @doc(BASE_REF) Change!string base_ref;
    @doc(PR_URL) Change!string pr_url;
    Change!string title;
}

@tool("code_ref_update", "Update a declared code pointer. Omitted fields remain; null or empty clears a field. Supply current version to reject stale changes. No verified review or merge evidence is changed.")
CodeRef codeRefUpdate(ref Caller c, CodeRefUpdate a)
{
    positive("code_ref_update", "reference", a.reference);
    positive("code_ref_update", "version", a.version_);
    return c.company.codeRefs.update(TicketId(a.ticket.id), c.staff, CodeRefId(a.reference), a.version_,
        CodeTargetPatch(a.repo_url, a.local_path, a.branch, a.base_ref, a.pr_url, a.title));
}

struct CodeRefRemove
{
    @doc("T-12") RefArg ticket;
    long reference, version_;
}

@tool("code_ref_remove", "Remove a declared code pointer from its ticket, with current version. Assignee, owner or manager only; no filesystem or remote changes.")
string codeRefRemove(ref Caller c, CodeRefRemove a)
{
    positive("code_ref_remove", "reference", a.reference);
    positive("code_ref_remove", "version", a.version_);
    return c.company.codeRefs.remove(TicketId(a.ticket.id), c.staff, CodeRefId(a.reference), a.version_);
}

struct TicketNote
{
    @doc("e.g. T-12") RefArg ticket;
    @doc("One line, max 240 chars") string text;
}

@tool("ticket_note", "Append one terse line to a ticket log: a finding, a decision, a handover fact. Not for discussion (open a conversation and link it) and not for status (use ticket_update now).")
string ticketNote(ref Caller c, TicketNote a)
{
    c.company.tickets.note(TicketId(a.ticket.id), c.staff, a.text);
    return "Noted";
}

struct ItemAdd
{
    @doc("T-12 or P:slug") string on;
    ItemKind kind;
    string text;
    @doc("Existing ticket that delivers this item") Nullable!RefArg sub_ticket;
    @doc("One line on why. Required when you change a ticket someone else is working.") Nullable!string reason;
}

@tool("item_add", "Add a structured item to a ticket (or project): something determined to be in scope, a key risk, a consideration, or a completion check. One terse line. On an epic, pass sub_ticket to farm a scope item out.")
string itemAdd(ref Caller c, ItemAdd a)
{
    AddItem p = {on: a.on, by: c.staff, kind: a.kind, text: a.text, sub_ticket: a.sub_ticket.isNull ? TicketId.init : TicketId(a.sub_ticket.get.id), reason: a.reason.get(null)};
    return "Added #" ~ c.company.tickets.addItem(p).to!string;
}

struct FinalisationArtifactRecord
{
    @doc("T-12") RefArg ticket;
    ArtifactInput input;
}

private Json finalisation(I)(ref Caller c, string tool, RefArg ticket, I input, Json delegate(TicketId, I) record)
{
    import std.array : join;
    import headcount.company.finalisation : faults;

    const bad = faults(input, "input");
    if (bad.length) fail("Bad arguments for " ~ tool ~ ": " ~ bad.join("; "));
    return record(TicketId(ticket.id), input);
}

@tool("finalisation_artifact_record", "Append a D-103 artifact metadata declaration/version. Operator attestation requires management. No ownership verification, grant or filesystem action.", false, true)
Json finalisationArtifactRecord(ref Caller c, FinalisationArtifactRecord a)
{
    return finalisation(c, "finalisation_artifact_record", a.ticket, a.input, (TicketId t, ArtifactInput i) => c.company.finalisation.recordArtifact(c.staff, t, i));
}

struct FinalisationPlanRecord
{
    @doc("T-12") RefArg ticket;
    PlanInput input;
}

@tool("finalisation_plan_record", "Append an immutable metadata-only proposal with exact expected review/artifact/reference tokens. Supersession is CAS. Never grants execution or completion.", false, true)
Json finalisationPlanRecord(ref Caller c, FinalisationPlanRecord a)
{
    return finalisation(c, "finalisation_plan_record", a.ticket, a.input, (TicketId t, PlanInput i) => c.company.finalisation.recordPlan(c.staff, t, i));
}

struct FinalisationObservationRecord
{
    @doc("T-12") RefArg ticket;
    StepInput input;
}

@tool("finalisation_observation_record", "Append a simulated, blocked or informational metadata observation. Requires exact current plan/artifact and previous attempt. No actual intent/success or Finalised.", false, true)
Json finalisationObservationRecord(ref Caller c, FinalisationObservationRecord a)
{
    return finalisation(c, "finalisation_observation_record", a.ticket, a.input, (TicketId t, StepInput i) => c.company.finalisation.recordObservation(c.staff, t, i));
}

enum MetadataKind : string
{
    artifact = "artifact",
    plan = "plan",
    step = "step",
    all = "all",
}

struct FinalisationMetadataGet
{
    @doc("T-12") RefArg ticket;
    Nullable!MetadataKind kind;
    Nullable!long record;
}

@tool("finalisation_metadata_get", "Read metadata-only finalisation history and derived drift. All-staff ticket read policy. Records do not imply execution authority.", false, true)
Json finalisationMetadataGet(ref Caller c, FinalisationMetadataGet a)
{
    import headcount.company.finalisation : Kind;

    if (!a.record.isNull && a.record.get <= 0) fail("Bad arguments for finalisation_metadata_get: record: Too small: expected number to be >0");
    const kind = a.kind.get(MetadataKind.all);
    return c.company.finalisation.read(TicketId(a.ticket.id), kind == MetadataKind.all ? Nullable!Kind.init : Nullable!Kind(cast(Kind) cast(string) kind), a.record);
}

struct RecordCommand
{
    @doc("T-n") RefArg ticket;
    @doc("Checklist item number") Nullable!RefArg item;
    string command, cwd;
    long exit_code;
    string started_at, ended_at;
    Nullable!string note, output, log_path;
    @doc(`Images to post with the message: png, jpeg, gif or webp, at most 5 MB each and 4 per message. Each needs either data or path. The message gets a marker "[image A-n: name]" per image; readers open one with attachment_view.`)
    @optional ImageArg[] screenshot;
}

@tool("record_command", "Attach evidence of a command already run to a ticket (does not execute it). Retains at most 64 KiB UTF-8 output, keeping head and tail. Supply output or log_path in your granted workspace, an optional checklist item and at most one screenshot.")
CommandResult recordCommand(ref Caller c, RecordCommand a)
{
    import std.array : join;
    import std.file : exists, isFile;
    import headcount.company.evidence : Command;

    string[] bad;
    if (!a.command.length) bad ~= "command: Too small: expected string to have >=1 characters";
    if (!a.cwd.length) bad ~= "cwd: Too small: expected string to have >=1 characters";
    if (bad.length) fail("Bad arguments for record_command: " ~ bad.join("; "));
    if (a.output.isNull == a.log_path.isNull) fail("Give exactly one of output or log_path.");
    if (a.screenshot.length > 1) fail("At most one screenshot per command result.");
    Command run = {by: c.staff, session: c.session, ticket: TicketId(a.ticket.id), item: a.item.isNull ? ItemId.init : ItemId(a.item.get.id), command: a.command, cwd: a.cwd,
        exitCode: a.exit_code, startedAt: a.started_at, endedAt: a.ended_at, note: a.note.get(""), output: a.output.get(null)};
    if (!a.log_path.isNull)
    {
        if (!c.session) fail("log_path requires an agent session; send output text instead.");
        run.file = c.company.sessions.writablePath(c.session, a.log_path.get);
        if (!run.file.length) fail("Log must be inside your home or a granted work directory.");
        if (!run.file.exists || !run.file.isFile) fail("Log must be a file.");
    }
    auto shots = readImages(c, a.screenshot);
    if (shots.length) run.screenshot = shots[0];
    return c.company.evidence.record(run);
}

struct CommandResultView
{
    @doc("R-n") RefArg result;
    Nullable!bool screenshot;
}

@tool("command_result_view", "Read retained command output as text with metadata, without filesystem access. Set screenshot to view its optional image.")
Output commandResultView(ref Caller c, CommandResultView a)
{
    import headcount.wire : toWire;

    const r = c.company.evidence.get(a.result.id);
    if (a.screenshot.get(false))
    {
        string mime;
        auto image = c.company.evidence.screenshot(r.id, mime);
        return Output(Picture("R-" ~ r.id.to!string ~ " screenshot", mime, image));
    }
    auto shown = toWire(r);
    shown["output"] = c.company.evidence.output(r.id);
    return Output(shown);
}

struct ItemSet
{
    @doc("Item number, e.g. #31") RefArg item;
    Nullable!ItemState state;
    @doc("One line: how addressed / proof / why struck") Nullable!string outcome;
    @doc("Reword the item") Nullable!string text;
    @doc("One line on why. Required when you change a ticket someone else is working (for a strike, the outcome serves).") Nullable!string reason;
}

@tool("item_set", `Update an item. state "done": it has been addressed (checklist items need an outcome stating the proof). state "struck": the original assessment was wrong, excessive, or the path was abandoned; the outcome must say why so nobody repeats it. Struck items stay visible, crossed out; on a ticket already under way, striking adds a check to prove nothing of it remains in the deliverable.`)
string itemSet(ref Caller c, ItemSet a)
{
    return c.company.tickets.setItem(ItemId(a.item.id), c.staff, ItemPatch(a.state, a.outcome.get(null), a.text.get(null), a.reason.get(null)));
}

unittest
{
    import std.algorithm : canFind, startsWith;
    import std.exception : collectExceptionMsg;
    import std.string : splitLines;

    import vibe.data.json : Json;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.tools : allTools;

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id, ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    auto tools = allTools();
    auto asManu = Caller(company, manu), asAda = Caller(company, ada);
    string text(ref Caller c, string name, Json args) => tools.call(c, name, args).text;

    // File a ticket with items; read it back.
    const made = text(asManu, "ticket_create", Json(["title": Json("Write the store"), "label": Json("store"), "assignee": Json("ada"), "brief": Json("Rows in.\nRows out."),
        "items": Json([Json(["kind": Json("check"), "text": Json("Tests pass")])]), "tags": Json([Json("d")])])).splitLines;
    assert(made[0] == "T-1 [task] Write the store" && made[1] == `open · normal · label "store" · assignee @ada · owner @manu · #d` && made[2] == "Now: (not set)");
    assert(made[3 .. 6] == ["Brief:", "  Rows in.", "  Rows out."] && made.canFind!(l => l.canFind("Tests pass")) && !made.canFind!(l => l.startsWith("Log (")));
    assert(collectExceptionMsg(text(asManu, "ticket_create", Json.emptyObject)) == "Bad arguments for ticket_create: title: Invalid input: expected string, received undefined");
    assert(collectExceptionMsg(text(asManu, "ticket_get", Json(["ticket": Json("T-9")]))) == "No such ticket: T-9");

    // Change it, note it, and see the log.
    assert(text(asAda, "ticket_update", Json(["ticket": Json("T-1"), "status": Json("in_progress"), "now": Json("Reading rows")])).canFind("open → in_progress"));
    assert(text(asAda, "ticket_note", Json(["ticket": Json(1), "text": Json("Rows read by column name")])) == "Noted");
    const shown = text(asAda, "ticket_get", Json(["ticket": Json("T-1"), "log": Json(1)])).splitLines;
    assert(shown[1].startsWith("in_progress · normal") && shown[2] == "Now: Reading rows" && shown[$ - 2].startsWith("Log (1 of ") && shown[$ - 1].canFind("@ada: Rows read by column name"));

    // Items.
    assert(text(asAda, "item_add", Json(["on": Json("T-1"), "kind": Json("risk"), "text": Json("Locking")])) == "Added #2");
    assert(text(asAda, "item_set", Json(["item": Json("#2"), "state": Json("done"), "outcome": Json("One writer")])).length);
    assert(collectExceptionMsg(text(asAda, "item_set", Json(["item": Json("#2"), "state": Json("gone")])))
        == "Bad arguments for item_set: state: Invalid option: expected one of \"open\"|\"done\"|\"struck\"");

    // Listing: mine, and by status.
    assert(text(asManu, "issue_file", Json(["title": Json("Index the log"), "found_in": Json("T-1")])) == "Filed T-2 in the backlog");
    assert(company.tickets.get(TicketId(2)).origin_ticket_id.get == TicketId(1) && text(asManu, "ticket_get", Json(["ticket": Json(2)])).canFind("Found while working T-1"));
    assert(tools.call(asAda, "ticket_list", Json(["mine": Json(true)])).value.length == 1 && tools.call(asAda, "ticket_list", Json.emptyObject).value.length == 2);
    assert(tools.call(asAda, "ticket_list", Json(["status": Json("backlog")])).value.length == 1 && tools.call(asManu, "ticket_list", Json(["owned": Json(true), "kind": Json("task")])).value.length == 1);

    // Code references: add, change one field and clear another, remove.
    auto added = tools.call(asAda, "code_ref_add", Json(["ticket": Json("T-1"), "repo_url": Json("https://github.com/acme/app"), "branch": Json("edge"), "title": Json("Store")])).value;
    assert(added["id"] == 1 && added["version"] == 1 && added["branch"] == "edge");
    auto changed = tools.call(asAda, "code_ref_update", Json(["ticket": Json("T-1"), "reference": Json(1), "version": Json(1), "branch": Json("store"), "title": Json(null)])).value;
    assert(changed["version"] == 2 && changed["branch"] == "store" && changed["title"].type == Json.Type.null_ && changed["repo_url"] == "https://github.com/acme/app");
    assert(text(asAda, "ticket_get", Json(["ticket": Json(1)])).canFind("Code references (declared pointers; not merge evidence):"));
    assert(collectExceptionMsg(text(asAda, "code_ref_remove", Json(["ticket": Json("T-1"), "reference": Json(1), "version": Json(0)])))
        == "Bad arguments for code_ref_remove: version: Too small: expected number to be >0");
    assert(text(asAda, "code_ref_remove", Json(["ticket": Json("T-1"), "reference": Json(1), "version": Json(2)])) == "Code reference removed");

    // Links show on both records.
    assert(text(asAda, "link_add", Json(["from": Json("T-1"), "to": Json("T-2"), "note": Json("found here")])) == "Linked T-1 ↔ T-2");
    assert(text(asAda, "ticket_get", Json(["ticket": Json(2)])).splitLines.canFind!(l => l.startsWith("Linked: ") && l.canFind("T-1")));
}

unittest
{
    import std.base64 : Base64;
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;

    import vibe.data.json : Json;

    import headcount.company : testCompany;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire;
    import headcount.db : now;
    import headcount.tools : allTools;

    auto company = testCompany();
    scope (exit) company.close();
    const root = buildPath(tempDir, "headcount-evidence-tools-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) rmdirRecurse(root);
    company.db.context = new CompanyContext(root);
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    const home = buildPath(root, "homes", "S-1-ada"), work = buildPath(root, "work");
    mkdirRecurse(home);
    mkdirRecurse(work);
    static immutable ubyte[] png = [0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
    write(buildPath(home, "build.log"), "58 modules passed\n");
    write(buildPath(home, "shot.png"), png);
    write(buildPath(work, "granted.log"), "from the work folder\n");
    write(buildPath(root, "secret.log"), "Not ada's.");
    const session = SessionId(company.db.insert("INSERT INTO sessions (staff_id,status,home_dir,created_at,updated_at) VALUES (?,?,?,?,?)", ada, "running", home, now(), now()));
    auto tools = allTools();
    auto asAda = Caller(company, ada, session), asManu = Caller(company, manu);
    tools.call(asManu, "ticket_create", Json(["title": Json("Write the store"), "assignee": Json("ada"), "workdirs": Json([Json(work)])]));

    // A session writes to its home and to the folders its open tickets grant, and names files nowhere else.
    assert(company.sessions.writableDirs(session) == [home, work]);
    assert(company.sessions.writablePath(session, "build.log").length && company.sessions.writablePath(session, buildPath(work, "granted.log")).length
        && !company.sessions.writablePath(session, "../../secret.log").length && !company.sessions.writablePath(session, buildPath(root, "secret.log")).length);

    Json run(string[string] more)
    {
        auto args = Json(["ticket": Json("T-1"), "command": Json("dub test"), "cwd": Json(home), "exit_code": Json(0), "started_at": Json("2026-12-01T10:00:00Z"),
            "ended_at": Json("2026-12-01T10:00:09Z")]);
        foreach (key, value; more) args[key] = value;
        return args;
    }

    assert(collectExceptionMsg(tools.call(asAda, "record_command", run(null))) == "Give exactly one of output or log_path.");
    assert(collectExceptionMsg(tools.call(asAda, "record_command", run(["output": "x", "log_path": "build.log"]))) == "Give exactly one of output or log_path.");
    assert(collectExceptionMsg(tools.call(asAda, "record_command", run(["log_path": "../../secret.log"]))) == "Log must be inside your home or a granted work directory.");
    assert(collectExceptionMsg(tools.call(asAda, "record_command", run(["log_path": "none.log"]))) == "Log must be a file.");
    assert(collectExceptionMsg(tools.call(asManu, "record_command", run(["log_path": "build.log"]))) == "log_path requires an agent session; send output text instead.");
    auto args = run(["log_path": "build.log", "note": "After the fix"]);
    args["screenshot"] = Json([Json(["path": Json("shot.png")])]);
    auto recorded = tools.call(asAda, "record_command", args).value;
    assert(recorded["id"] == 1 && recorded["ticket_id"] == 1 && recorded["exit_code"] == 0 && recorded["original_bytes"] == 18 && recorded["screenshot_mime"] == "image/png"
        && recorded["session_id"] == session.value && recorded["note"] == "After the fix", recorded.toString);
    assert(tools.call(asManu, "record_command", run(["output": "typed in"])).value["session_id"].type == Json.Type.null_);

    // Anyone reads the output back; the screenshot comes as an image, which text-only callers are told of.
    auto shown = tools.call(asManu, "command_result_view", Json(["result": Json("R-1")]));
    assert(shown.picture.isNull && shown.value["output"] == "58 modules passed\n" && shown.value["command"] == "dub test");
    auto image = tools.call(asManu, "command_result_view", Json(["result": Json("R-1"), "screenshot": Json(true)]));
    assert(image.picture.get.mime == "image/png" && image.picture.get.data == png
        && image.text == "R-1 screenshot\n(An image: agents see it through attachment_view; the web UI shows it inline.)");
    assert(collectExceptionMsg(tools.call(asManu, "command_result_view", Json(["result": Json("R-2"), "screenshot": Json(true)]))) == "No screenshot on this command result.");

    // An image posted by path is read from the session's folders, and looked at again by its number.
    const chat = tools.call(asAda, "conv_open", Json(["title": Json("Build"), "members": Json([Json("manu")]), "message": Json("Started")])).text;
    assert(collectExceptionMsg(tools.call(asAda, "conv_post", Json(["conversation": Json("C-1"), "message": Json("see"), "images": Json([Json(["path": Json("../../secret.log")])])])))
        == "../../secret.log: you can only attach files from your home or a work directory your tickets grant.", chat);
    assert(collectExceptionMsg(tools.call(asAda, "conv_post", Json(["conversation": Json("C-1"), "message": Json("see"), "images": Json([Json(["path": Json("none.png")])])])))
        == "none.png: no such file.");
    tools.call(asAda, "conv_post", Json(["conversation": Json("C-1"), "message": Json("see"), "images": Json([Json(["path": Json("shot.png")])])]));
    auto viewed = tools.call(asManu, "attachment_view", Json(["attachment": Json("A-1")]));
    assert(viewed.picture.get.data == png && viewed.picture.get.caption[0 .. 49] == "A-1: image/png, 12 bytes, posted by @ada in C-1 a", viewed.picture.get.caption);
    assert(collectExceptionMsg(tools.call(asManu, "attachment_view", Json(["attachment": Json("A-9")]))) == "No such attachment: A-9");
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, rmdirRecurse, tempDir;
    import std.path : buildPath;

    import vibe.data.json : parseJsonString;

    import headcount.company : testCompany;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire;
    import headcount.tools : allTools;

    auto company = testCompany();
    scope (exit) company.close();
    const root = buildPath(tempDir, "headcount-finalisation-tools-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    company.db.context = new CompanyContext(root, "main");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    auto tools = allTools();
    auto asManu = Caller(company, manu);
    tools.call(asManu, "ticket_create", Json(["title": Json("Write the store")]));

    // The finalisation records are given as nested objects, refused in full when unsound, and read back by kind.
    Json artifact(string json) => Json(["ticket": Json("T-1"), "input": parseJsonString(json)]);
    assert(collectExceptionMsg(tools.call(asManu, "finalisation_artifact_record", artifact(`{"request_key":"bad key","predecessor":null,"state":"nope","kind":"repository","identity":{"bogus":"x"},
        "evidence_refs":[],"reason":"r"}`))) == "Bad arguments for finalisation_artifact_record: input.state: Invalid option: expected one of "
        ~ `"declared"|"operator_attested_metadata"|"withdrawn"; input.identity: Unrecognized key: "bogus"`, collectExceptionMsg(tools.call(asManu, "finalisation_artifact_record",
            artifact(`{"request_key":"bad key","predecessor":null,"state":"nope","kind":"repository","identity":{"bogus":"x"},"evidence_refs":[],"reason":"r"}`))));
    assert(collectExceptionMsg(tools.call(asManu, "finalisation_artifact_record", artifact(`{"request_key":"bad key","predecessor":null,"state":"declared","kind":"repository","identity":{},
        "evidence_refs":[],"reason":"r"}`))) == "Bad arguments for finalisation_artifact_record: input.request_key: Invalid string: must match pattern /^[A-Za-z0-9._:-]{1,128}$/; "
        ~ "input.identity: Provide a declared identity");
    auto made = tools.call(asManu, "finalisation_artifact_record", artifact(`{"request_key":"k1","predecessor":null,"state":"declared","kind":"repository","identity":{"path":"/work/repo","ref":"main"},
        "evidence_refs":["T-1"],"reason":"The checkout this ticket used"}`)).value;
    assert(made["id"] == 1 && made["status"] == "needs_evidence" && made["canonical_json"].get!string.canFindText(`"identity":{"path":"/work/repo","ref":"main"}`), made.toString);
    auto all = tools.call(asManu, "finalisation_metadata_get", Json(["ticket": Json("T-1")])).value;
    assert(all["artifact"].length == 1 && all["plan"].length == 0 && all["step"].length == 0);
    assert(tools.call(asManu, "finalisation_metadata_get", Json(["ticket": Json("T-1"), "kind": Json("artifact"), "record": Json(1)])).value["hash"] == made["hash"]);
    assert(tools.call(asManu, "finalisation_metadata_get", Json(["ticket": Json("T-1"), "kind": Json("plan")])).value["artifact"].type == Json.Type.undefined);
    assert(collectExceptionMsg(tools.call(asManu, "finalisation_metadata_get", Json(["ticket": Json("T-1"), "record": Json(1)]))) == "Choose a metadata kind for a record ID.");
}

version (unittest) private bool canFindText(string text, string part)
{
    import std.algorithm : canFind;

    return text.canFind(part);
}

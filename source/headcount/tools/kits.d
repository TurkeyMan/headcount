/**
 * What an agent is shown of the tool table.
 *
 * What is offered sits in an agent's context from its first word to its last, and an agent picks a tool by
 * what it expects of it. So the few tools that nearly every session uses are offered as they are, in full.
 * The rest are gathered into kits, each named for what an agent has in mind when it needs one: `forge`,
 * `worktree`, `staff`. A kit is one tool that is told which `action` to take. Its description says what it is
 * good for and gives each action a line with its arguments, enough to make most calls outright. The full
 * account of an action comes when it is asked for, and by itself when a call got the arguments wrong.
 *
 * Every tool keeps its own name in the table, in logs and in what people wrote about it. A kit knows an
 * action by that name too.
 */
module headcount.tools.kits;

import std.algorithm : canFind, filter, map;
import std.array : array, join;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.company.types : fail, StaffKind;
import headcount.tools : Caller, Tool, Tools;

/// One thing a kit does.
struct Act
{
    string name;
    string tool; /// the tool that does it
    string does; /// in a few words, for whoever is choosing
    bool managers; /// of no use without management rights, so shown only to those who have them
}

/// Tools offered as one.
struct Kit
{
    string name;
    string about; /// what to expect of it
    Act[] acts;
}

/// A tool as it is offered.
struct Offer
{
    string name, description;
    Json schema;
}

/// The tools offered by themselves: those that nearly every session uses.
immutable ALONE = ["whoami", "search", "kb_read", "ticket_get", "ticket_update", "conv_read", "conv_post", "status_update", "rest_note", "session_end"];

/// The action by which a kit explains itself.
enum HELP = "help";

/// Said to a client when it connects. Clients keep little of it, so what matters comes first.
enum INTRODUCTION = "Headcount is the organization you work in: its tickets, conversations, knowledge, people and code. "
    ~ "Everyday tools stand alone. The others cover one area each and take an `action` with its `args`; `help` as the action, with the action's name in `args`, explains one in full. "
    ~ "Where a text names an operation such as pr_create, item_set or conv_open, that is an action of the tool for its area.";

/// Every kit.
immutable(Kit[]) KITS = [
    Kit("ticket", "Work items beyond reading one (ticket_get) and changing its state (ticket_update): find and create tickets, keep the checklist and the log, attach proof, sign off.", [
        Act("list", "ticket_list", "find tickets: yours, a project's, unassigned, by text, tag or status"),
        Act("create", "ticket_create", "a task, an epic or a sub-ticket of one, with its checklist"),
        Act("issue_file", "issue_file", "put a bug or idea outside your work in the backlog for triage"),
        Act("note", "ticket_note", "one line in the ticket's log: a finding, a decision"),
        Act("item_add", "item_add", "add a scope, risk, consideration or check to a ticket (on: T-12) or project (on: P:slug)"),
        Act("item_set", "item_set", "mark an item done with its proof, strike it with why, or reword it"),
        Act("sign_off", "ticket_sign_off", "finish work that needs no independent review"),
        Act("link", "link_add", "cross-reference two records"),
        Act("code_ref_add", "code_ref_add", "say where the ticket's code is: repository, branch, PR"),
        Act("code_ref_update", "code_ref_update", "change one"),
        Act("code_ref_remove", "code_ref_remove", "remove one"),
        Act("record_command", "record_command", "keep a command's output as evidence"),
        Act("command_result", "command_result_view", "read such evidence"),
        Act("templates", "template_list", "ready-made briefs and checklists"),
        Act("template_define", "template_define", "write one", true),
        Act("finalisation_get", "finalisation_metadata_get", "read a ticket's finalisation records"),
        Act("finalisation_artifact", "finalisation_artifact_record", "declare an artifact", true),
        Act("finalisation_plan", "finalisation_plan_record", "propose a plan", true),
        Act("finalisation_observation", "finalisation_observation_record", "record an observation", true),
    ]),
    Kit("review", "Independent review of finished work: ask for one, read what is to be reviewed and what was found, give your verdict, and land what passed.", [
        Act("request", "review_request", "ask for review; for a PR, packet: {prs: [url]}"),
        Act("get", "review_get", "the round to review with its source_id and PR heads, or the report on yours"),
        Act("submit", "review_submit", "the reviewer's verdict, with every finding"),
        Act("rebase", "review_rebase", "carry a pass over a trivial rebase"),
        Act("land_review", "land_review", "bind a pass to an exact commit, where the host lands changes itself"),
        Act("land_assert_rebase", "land_assert_rebase", "vouch for a clean rebase of one"),
        Act("land_request", "land_request", "queue one", true),
        Act("land_status", "land_status", "how a landing went"),
    ]),
    Kit("forge", "GitHub, through the company's own account, so you need no credentials: pull requests and their comments, CI down to the log of the step that failed, build artifacts, releases and issues. "
        ~ "Use it for whatever you would open github.com or run gh for. Repositories are those linked to projects; `repo` (owner/name) can be left out when yours has one. Get and push code with worktree.", [
        Act("pr_create", "pr_create", "open a PR for a worktree you pushed"),
        Act("pr_get", "pr_get", "read a PR as it is now: description and state, its diff, or its commits"),
        Act("pr_update", "pr_update", "its title, body, draft or ready"),
        Act("pr_comments", "pr_comments", "read comments, reviews and threads"),
        Act("pr_comment", "pr_comment", "comment on the PR, on a line, or in reply"),
        Act("pr_thread_resolve", "pr_thread_resolve", "resolve or reopen a review thread"),
        Act("pr_close", "pr_close", "close without merging"),
        Act("pr_merge", "pr_merge", "merge", true),
        Act("ci_runs", "forge_ci_runs", "CI runs of a PR, branch or commit; with run its jobs and steps; with job its log, with step that step's part"),
        Act("ci_artifacts", "forge_ci_artifacts", "what a run built"),
        Act("releases", "forge_releases", "releases and their files"),
        Act("download", "forge_artifact_download", "fetch an artifact or release file into your home"),
        Act("read_status", "forge_artifact_status", "result of a read or download that was still pending"),
        Act("op_status", "forge_op_status", "result of a write that was still pending"),
        Act("issues", "forge_issues", "list issues"),
        Act("issue_get", "forge_issue_get", "read one with its comments"),
        Act("issue_comment", "forge_issue_comment", "comment on one"),
        Act("issue_close", "forge_issue_close", "close or reopen one"),
        Act("connection_get", "forge_connection_get", "accounts, linked repositories, required checks"),
        Act("connection_set", "forge_connection_set", "connect an account", true),
        Act("account_stage", "forge_account_stage", "enroll a read-only app installation", true),
        Act("connection_clear", "forge_connection_clear", "disconnect an account", true),
        Act("project_repository_set", "forge_project_repository_set", "link a repository to a project", true),
        Act("ci_policy_set", "forge_ci_policy_set", "which checks a PR needs", true),
        Act("pr_policy_set", "pr_policy_set", "how far a PR may fall behind", true),
    ]),
    Kit("worktree", "A checkout of a project's repository to work in, on your own branch in your home, and the way to push it. Commit with git as usual; no GitHub credentials are needed. Then forge pr_create.", [
        Act("create", "worktree_create", "a fresh checkout and branch"),
        Act("push", "worktree_push", "push its branch to GitHub"),
        Act("fetch", "worktree_fetch", "refresh origin/* before a rebase or diff"),
        Act("status", "worktree_status", "path and branch, or how a pending operation went"),
        Act("remove", "worktree_remove", "when you are done with it"),
        Act("request", "worktree_request", "a checkout at a path your ticket names"),
    ]),
    Kit("conversation", "Talk with people and agents, beyond reading (conv_read) and posting (conv_post): start a conversation with someone, find one, bring others in, see posted images, record what came of it.", [
        Act("open", "conv_open", "start one with one or more members (handles)"),
        Act("list", "conv_list", "yours, or all by kind, tag or status"),
        Act("invite", "conv_invite", "bring others in"),
        Act("edit", "conv_edit", "title, agenda, tags"),
        Act("conclude", "conv_conclude", "close it with what was decided"),
        Act("image", "attachment_view", "look at a posted image (A-12)"),
    ]),
    Kit("ask", "Get something from a person that you cannot go on without: a decision that is theirs to make, a thing only a human can do, or help from your manager. It is put in front of them and the answer comes back to you.", [
        Act("decision", "ask_decision", "a choice, with its options and your recommendation"),
        Act("assistance", "ask_assistance", "a one-off action by a human: sign in, plug in, approve"),
        Act("escalate", "escalate", "raise a problem you cannot or should not solve alone"),
        Act("answer", "decision_answer", "answer one asked of you"),
        Act("list", "decision_list", "what is waiting, on you or for you"),
        Act("get", "decision_get", "one request with its answer"),
        Act("revise", "decision_revise", "change a request of yours"),
        Act("withdraw", "decision_withdraw", "drop one"),
    ]),
    Kit("notices", "What reaches you and others without a conversation: your inbox, following a ticket, project, topic or repository, the activity feed, and announcements.", [
        Act("inbox", "inbox", "your notices"),
        Act("subscribe", "subscribe", "be told when something happens to a record or of a kind of event"),
        Act("subscriptions", "subscriptions", "what you follow"),
        Act("unsubscribe", "unsubscribe", "stop following"),
        Act("events", "events_recent", "what happened lately, across the organization"),
        Act("broadcast", "broadcast_notice", "tell several people something short-lived, no reply expected"),
        Act("broadcast_wake", "broadcast_wake", "whether announcements may wake you"),
    ]),
    Kit("kb", "Write down what others can reuse: the company knowledge base, beyond finding (search) and reading (kb_read) an article.", [
        Act("write", "kb_write", "a new article, or a change to one"),
        Act("history", "kb_history", "earlier versions"),
        Act("archive", "kb_archive", "retire an obsolete article"),
        Act("tags", "tags_list", "tags in use"),
        Act("query", "knowledge_query", "search by record type and tags, page by page"),
    ]),
    Kit("memory", "Your notes to your later sessions, and notes shared by everyone in your role or on a project. whoami shows what there is; this reads and writes it.", [
        Act("get", "context_get", "one memory in full, or the index"),
        Act("set", "context_set", "save one; scope: me, a role's slug or P:project"),
        Act("delete", "context_delete", "remove a stale one"),
    ]),
    Kit("vault", "Files that outlive your session: reports, builds and data worth keeping. Your home is removed when the session ends.", [
        Act("store", "vault_store", "keep a file or folder"),
        Act("search", "vault_search", "find what was kept"),
        Act("fetch", "vault_fetch", "copy an item into your home"),
    ]),
    Kit("project", "Projects at a glance: what they are, how they are doing, what is next.", [
        Act("list", "project_list", "all, with health"),
        Act("status", "project_status", "one: milestones, risks, open tickets"),
        Act("define", "project_define", "create one, or keep its state current"),
        Act("milestone", "milestone_set", "add or change a milestone"),
    ]),
    Kit("staff", "The people and agents you work with: who knows about something, who does what, who reports to whom. Managers also hire, set up roles and accounts, and put temporary workers on tickets here.", [
        Act("who_knows", "who_knows", "who has context on a topic, and what is written about it"),
        Act("list", "staff_list", "everyone, and what they are working on"),
        Act("org_chart", "org_chart", "roles and reporting lines"),
        Act("expertise", "expertise_set", "say what you hold context on, so others find you"),
        Act("accounts", "account_list", "model accounts and what is left of their limits"),
        Act("worker_spawn", "worker_spawn", "put a temporary worker on a ticket"),
        Act("retire", "staff_retire", "retire a temporary worker"),
        Act("restore", "staff_restore", "bring one back"),
        Act("hire", "staff_hire", "add a standing member", true),
        Act("set", "staff_set", "a member's model, account, access, persona", true),
        Act("pause", "staff_pause", "pause or resume an agent", true),
        Act("delete", "staff_delete", "delete a worker for good", true),
        Act("seat", "seat_assign", "seat a member in a role, or end it", true),
        Act("position_define", "position_define", "create or change a role", true),
        Act("position_clone", "position_clone", "copy one", true),
        Act("position_delete", "position_delete", "remove one", true),
        Act("account_define", "account_define", "register or change an account", true),
        Act("account_delete", "account_delete", "remove one", true),
        Act("guidance_set", "startup_guidance_set", "what sessions are told at the start", true),
        Act("guidance_backfill", "startup_homes_backfill", "write it into homes that lack it", true),
    ]),
    Kit("session", "Agent sessions and their records: read back what was said and done, yours or a colleague's, even after it ended; see who is running or stopped; hand work to a fresh session.", [
        Act("record_read", "record_read", "a session's full record, page by page or by text"),
        Act("record_query", "record_query", "find text across records"),
        Act("list", "sessions_list", "sessions and their state"),
        Act("summary", "sessions_summary", "how many are in each state"),
        Act("stoppages", "stoppages", "where work has stopped, and why"),
        Act("handover_give", "handover_give", "go on in a fresh session of yourself, from a brief"),
        Act("handover", "session_handover", "ask another session to do so"),
        Act("staff_handover", "staff_handover", "hand an agent's work to another agent"),
        Act("effort", "session_effort", "how hard a session thinks"),
        Act("switch", "session_switch", "move a session to another model or account"),
        Act("interrupt", "session_interrupt", "stop a running turn", true),
        Act("input", "session_input", "type into a session", true),
        Act("host_pause", "host_pause", "pause or resume all agents", true),
        Act("host_restart", "host_restart", "restart the host", true),
    ]),
];

/// A call as the table takes it.
struct Resolved
{
    string tool;
    Json args;
    bool viaKit; /// the caller has not seen the tool's schema
    string help; /// what to answer with, for a caller who asked for an explanation; no tool is called
}

private immutable(Kit)* kitNamed(string name)
{
    foreach (ref k; KITS) if (k.name == name) return &k;
    return null;
}

// What of a kit is of use to a caller.
private immutable(Act)[] actsFor(ref immutable Kit kit, Tools table, bool person, bool manages)
{
    return kit.acts.filter!(a => (person || !table.find(a.tool).humanOnly) && (manages || !a.managers)).array;
}

private string line(const Act a, const Tool t) => "- " ~ a.name ~ "(" ~ t.signature ~ "): " ~ a.does;

/// What a caller is offered. People and managers are shown more than others; what anyone may do is up to each tool.
Offer[] offers(Tools table, ref Caller caller)
{
    const me = caller.company.org.staff(caller.staff);
    const person = me.kind == StaffKind.human, manages = caller.company.org.canManage(me);
    Offer[] all;
    foreach (name; ALONE)
    {
        auto t = table.find(name);
        all ~= Offer(name, t.description, t.schema);
    }
    foreach (ref k; KITS)
    {
        auto acts = actsFor(k, table, person, manages);
        if (!acts.length) continue;
        const description = k.about ~ "\n\nActions, with their args (? may be left out):\n" ~ acts.map!(a => line(a, *table.find(a.tool))).join("\n");
        all ~= Offer(k.name, description, Json(["type": Json("object"), "required": Json([Json("action")]), "properties": Json([
            "action": Json(["type": Json("string"), "description": Json("One of the actions above, or help")]),
            "args": Json(["type": Json("object"), "description": Json("The action's arguments by name; for help, {action: name}")])])]));
    }
    return all;
}

/// All there is to know about calling a tool.
string explained(string calledAs, const Tool t)
{
    import std.array : appender, replicate;

    auto text = appender!string;
    text ~= calledAs ~ "(" ~ t.signature ~ ")\n" ~ t.description;
    void fields(const Json schema, size_t depth)
    {
        const properties = schema["properties"];
        if (properties.type != Json.Type.object) return;
        foreach (string name, p; properties)
        {
            const list = p["type"] == "array";
            text ~= "\n" ~ replicate("  ", depth) ~ "- " ~ name;
            if (p["description"].type == Json.Type.string) text ~= ": " ~ p["description"].get!string;
            fields(list ? p["items"] : p, depth + 1);
        }
    }
    fields(t.schema, 0);
    return text.data;
}

// An action goes by the whole name of its tool too, which is also how to reach one of another kit's.
private string toolOf(ref immutable Kit kit, string action)
{
    foreach (ref a; kit.acts) if (a.name == action) return a.tool;
    return action;
}

/**
 * The name of the tool that a call comes to by its form alone, its arguments put in `args`. Whether there is
 * such a tool, and whether the arguments are right, is not looked at here.
 */
string unfolded(string name, ref Json args)
{
    auto kit = kitNamed(name);
    const sent = args; // looking for a key in what may be changed would add it
    if (kit is null || sent.type != Json.Type.object || sent["action"].type != Json.Type.string) return name;
    // Arguments belong in `args`. Those set beside the action are taken too.
    auto given = Json.emptyObject;
    Json inner;
    foreach (string key, value; args)
        if (key == "args") inner = value;
        else if (key != "action") given[key] = value;
    if (inner.type == Json.Type.string)
    {
        try inner = parseJsonString(inner.get!string);
        catch (Exception) {}
    }
    if (inner.type == Json.Type.object) foreach (string key, value; inner) given[key] = value;
    else if (inner.type != Json.Type.undefined && inner.type != Json.Type.null_) fail("args of " ~ name ~ " is to be an object of the action's arguments by name");
    const action = sent["action"].get!string;
    args = given;
    return toolOf(*kit, action);
}

/**
 * What to call for a call that was made. A name of the table's own is itself, whether or not it is offered
 * alone: it may come from a session that was offered more, or from someone's notes.
 */
Resolved resolve(Tools table, ref Caller caller, string name, const Json args)
{
    auto kit = kitNamed(name);
    if (kit is null)
    {
        auto t = table.find(name);
        return Resolved(name, t is null ? cast() args : loosened(cast() args, t.schema));
    }

    const me = caller.company.org.staff(caller.staff);
    auto shown = actsFor(*kit, table, me.kind == StaffKind.human, caller.company.org.canManage(me));
    string listed() => shown.map!(a => a.name).join(", ");
    if (args.type != Json.Type.object || args["action"].type != Json.Type.string) fail(name ~ " takes an action, one of: " ~ listed);
    const action = args["action"].get!string;
    Json given = cast() args;
    const tool = unfolded(name, given);
    if (action == HELP)
    {
        Resolved r = {tool: name ~ " " ~ HELP, args: given, viaKit: true};
        const about = given;
        if (about["action"].type != Json.Type.string)
        {
            r.help = kit.about ~ "\n\n" ~ shown.map!(a => line(a, *table.find(a.tool))).join("\n");
            return r;
        }
        const wanted = about["action"].get!string;
        auto t = table.find(toolOf(*kit, wanted));
        if (t is null) fail(name ~ " has no action " ~ wanted ~ ". It has: " ~ listed);
        r.help = explained(name ~ " " ~ wanted, *t);
        return r;
    }
    auto t = table.find(tool);
    if (t is null) fail(name ~ " has no action " ~ action ~ ". It has: " ~ listed);
    return Resolved(t.name, loosened(given, t.schema), true);
}

// Whether an object of this form must have the field.
private bool demanded(const Json schema, string field)
{
    return schema["required"].type == Json.Type.array && schema["required"][].canFind(Json(field));
}

/**
 * Arguments with what was plainly meant put in the form the schema asks for: a client that was given no
 * schema for an argument may send a number, a yes or no, or a list as text.
 */
Json loosened(Json value, const Json schema)
{
    import std.conv : ConvException, to;

    const type = schema["type"].type == Json.Type.string ? schema["type"].get!string : "";
    if (value.type == Json.Type.string)
    {
        const said = value.get!string;
        switch (type)
        {
        case "integer":
            try return Json(said.to!long);
            catch (ConvException) return value;
        case "number":
            try return Json(said.to!double);
            catch (ConvException) return value;
        case "boolean":
            return said == "true" ? Json(true) : said == "false" ? Json(false) : value;
        case "array", "object":
            Json parsed;
            try parsed = parseJsonString(said);
            catch (Exception) return value;
            if (parsed.type != (type == "array" ? Json.Type.array : Json.Type.object)) return value;
            return loosened(parsed, schema);
        default:
            return value;
        }
    }
    if (type == "array" && value.type == Json.Type.array)
        return Json(value[].map!(v => loosened(v, schema["items"])).array);
    if (type == "object" && value.type == Json.Type.object)
    {
        auto loose = Json.emptyObject;
        foreach (string key, v; value)
        {
            const field = schema["properties"].type == Json.Type.object ? schema["properties"][key] : Json.undefined;
            // Left empty where an empty text says nothing, as a reference or one of a few words: the same as left out.
            if (v == Json("") && field.type == Json.Type.object && (field["type"] != Json("string") || field["enum"].type == Json.Type.array) && !demanded(schema, key)) continue;
            loose[key] = field.type == Json.Type.object ? loosened(v, field) : v;
        }
        return loose;
    }
    return value;
}

unittest
{
    import std.algorithm : count, sort, sum, uniq;
    import std.exception : collectExceptionMsg;
    import std.string : startsWith;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.tools : allTools;

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, manager: "manu")).id;
    auto agent = Caller(company, ada), person = Caller(company, manu);
    auto table = allTools();

    // Every tool is offered in exactly one place, and no kit takes the name of a tool.
    string[] placed = ALONE.dup;
    foreach (ref k; KITS)
    {
        assert(table.find(k.name) is null, k.name);
        placed ~= k.acts.map!(a => a.tool).array;
        auto names = k.acts.map!(a => a.name.idup).array;
        assert(names.sort.uniq.count == k.acts.length && !names.canFind(HELP), k.name);
    }
    assert(placed.sort.array == table.all.map!(t => t.name.idup).array.sort.array);

    // No description is longer than clients show, and all of them together are a small part of what the whole table comes to.
    const forPerson = offers(table, person), forAgent = offers(table, agent);
    foreach (o; forPerson) assert(o.description.length <= 4000, o.name);
    static size_t size(const Offer[] all) => all.map!(o => o.description.length + o.schema.toString.length).sum;
    assert(size(forAgent) < size(forPerson) && size(forPerson) * 3 < table.all.map!(t => t.description.length + t.schema.toString.length).sum);

    // An agent without management rights is not shown what it could not use, nor what is kept for people.
    const staff = forAgent.filter!(o => o.name == "staff").front.description, session = forAgent.filter!(o => o.name == "session").front.description;
    assert(staff.canFind("- who_knows(topic)") && !staff.canFind("position_define") && !session.canFind("- input("));
    assert(forPerson.filter!(o => o.name == "session").front.description.canFind("- input("));

    // An action goes by its short name or the tool's own, its arguments in `args` or beside it.
    Resolved to(string name, string args) => resolve(table, agent, name, parseJsonString(args));
    auto r = to("ticket", `{"action":"item_set","args":{"item":31,"state":"done"}}`);
    assert(r.tool == "item_set" && r.viaKit && r.args == parseJsonString(`{"item":31,"state":"done"}`));
    assert(to("forge", `{"action":"ci_runs","pr":"248"}`) == Resolved("forge_ci_runs", parseJsonString(`{"pr":248}`), true));
    assert(to("forge", `{"action":"forge_ci_runs"}`).tool == "forge_ci_runs" && to("forge", `{"action":"worktree_push","args":"{\"name\":\"x\"}"}`).args["name"] == "x");
    assert(to("ticket_get", `{"ticket":"T-1","log":"3"}`) == Resolved("ticket_get", parseJsonString(`{"ticket":"T-1","log":3}`)) && to("conv_open", `{}`).tool == "conv_open");
    assert(collectExceptionMsg(to("vault", `{}`)) == "vault takes an action, one of: store, search, fetch");
    assert(collectExceptionMsg(to("vault", `{"action":"burn"}`)) == "vault has no action burn. It has: store, search, fetch");
    assert(collectExceptionMsg(to("vault", `{"action":"store","args":[1]}`)).startsWith("args of vault is to be an object"));

    // Help explains one action in full, or lists them.
    const one = to("review", `{"action":"help","args":{"action":"request"}}`).help;
    assert(one.startsWith("review request(ticket, ") && one.canFind(table.find("review_request").description) && one.canFind("\n- packet: ") && one.canFind("\n  - prs"), one);
    assert(to("vault", `{"action":"help"}`).help.canFind("- fetch(item)"));
    assert(collectExceptionMsg(to("vault", `{"action":"help","args":{"action":"burn"}}`)) == "vault has no action burn. It has: store, search, fetch");

    // Text is taken for what the schema asks only when it plainly is that.
    const schema = parseJsonString(`{"type":"object","properties":{"n":{"type":"integer"},"on":{"type":"boolean"},"tags":{"type":"array","items":{"type":"string"}},"ref":{"type":["string","number"]}}}`);
    assert(loosened(parseJsonString(`{"n":"12","on":"true","tags":"[\"a\"]","ref":"12","more":"1"}`), schema) == parseJsonString(`{"n":12,"on":true,"tags":["a"],"ref":"12","more":"1"}`));
    assert(loosened(parseJsonString(`{"n":"many","on":"maybe","tags":"a"}`), schema) == parseJsonString(`{"n":"many","on":"maybe","tags":"a"}`));
    // What was left empty was left out, unless it is asked for or an empty text means something.
    const lax = parseJsonString(`{"type":"object","required":["must"],"properties":{"must":{"type":["string","number"]},"ref":{"type":["string","number"]},"n":{"type":"integer"},"kind":{"type":"string","enum":["a"]},"who":{"type":"string"}}}`);
    assert(loosened(parseJsonString(`{"must":"","ref":"","n":"","kind":"","who":""}`), lax) == parseJsonString(`{"must":"","who":""}`));
}

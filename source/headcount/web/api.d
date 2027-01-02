/**
 * The API every company answers over HTTP: the read routes behind the web client's panels, and the tool
 * call route through which everything is changed.
 *
 * A route reads through the company's services and replies with their values; `toWire` gives them their
 * JSON form. Views that exist only for the client are structs declared here.
 */
module headcount.web.api;

import std.algorithm : among, any, canFind, filter, map, min;
import std.array : array;
import std.conv : to;
import std.regex : ctRegex, matchFirst, Regex;
import std.string : toLower;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.agent : Account, Turnlet;
import headcount.company : Company;
import headcount.company.conversations : ConversationFilter, ConversationPage, IndexMode, Message, ReadOptions;
import headcount.company.events : InboxOptions;
import headcount.company.memories : MemoryEntry;
import headcount.company.presence : Person;
import headcount.company.roles : accessOf, hostCodexSandbox, ModelChoices, RoleFolder, Roles;
import headcount.company.workdirs : WorkdirList, WorkdirScope;
import headcount.company.runtimes : RuntimeExplanation;
import headcount.company.sessions : providerStop;
import headcount.company.tickets : Blocker, TicketPage, TicketQuery;
import headcount.company.types;
import headcount.db : enumOf, isSafeInteger, now;
import headcount.pairs : Access, AccessRefused, By, OPERATIONS, Pairs, Party;
import headcount.tools : allTools, Caller;
import headcount.web.server : Call, FileReply, Route;
import headcount.wire : toWire;

private Route reading(R)(R pattern, Json delegate(ref Call) run) => Route("GET", cast(Regex!char) pattern, run);
private Route writing(R)(R pattern, Json delegate(ref Call) run) => Route("POST", cast(Regex!char) pattern, run);

// People as the client's lists show them, with the pull requests of each.
private Json personRows(Company company, Person[] people)
{
    return Json(people.map!((person) {
        auto row = toWire(person);
        row["pr_links"] = pullLinks(company, row);
        return row;
    }).array);
}

private Route filing(R)(R pattern, FileReply delegate(ref Call) file) => Route("GET", cast(Regex!char) pattern, null, 0, file);

// A piece of text a request must give, of at most `max` characters.
private string textIn(const Json body, string name, size_t max, string otherwise)
{
    import std.string : strip;

    if (body.type != Json.Type.object || body[name].type != Json.Type.string) fail(otherwise);
    const value = body[name].get!string.strip;
    if (!value.length || value.length > max) fail(otherwise);
    return value;
}

private string[] noteKeys(const Json keys, string otherwise)
{
    if (keys.type != Json.Type.array || keys.length > 500) fail(otherwise);
    string[] list;
    foreach (k; keys)
    {
        if (k.type != Json.Type.string || k.get!string.jsLength > 80) fail(otherwise);
        list ~= k.get!string;
    }
    return list;
}

private void managersOnly(ref Call call, string what)
{
    if (!call.company.org.canManage(call.company.org.staff(call.staff))) fail("Only a manager can " ~ what);
}

// Somebody of the company signed in at a browser: no agent, and no access token.
private void membersOnly(ref Call call)
{
    if (!call.principal.interactive) throw new AccessRefused("not_member", "Interactive sign-in required");
}

private By byOf(ref Call call) => By(call.staff.value, call.company.org.staff(call.staff).handle);

// A text field of what was sent; empty when there is none.
private string textOr(const Json body, string key)
{
    if (body.type != Json.Type.object || body[key].type != Json.Type.string) return "";
    return body[key].get!string;
}

private Pairs pairsOf(ref Call call)
{
    if (call.company.pairs is null) fail("This server keeps no access between companies.");
    return call.company.pairs;
}

// A request for access as the managers of one of the two companies see it. Keys are never part of that.
private Json accessJson(const Access a, long waiting)
{
    static Json or(string s) => s.length ? Json(s) : Json(null);
    return Json(["request": Json(a.request), "direction": Json(a.direction), "state": Json(a.state), "name": or(a.name), "local": Json(a.local),
        "peer": Json(["server": Json(a.peer.server), "company": Json(a.peer.company), "id": or(a.peer.id), "title": or(a.peer.title), "address": or(a.address)]),
        "identity": Json(a.checked ? "checked" : "claimed"), "permissions": Json(["ours": toWire(a.ours), "theirs": toWire(a.theirs)]),
        "made_at": Json(a.made_at), "deadline": Json(a.deadline), "active_at": or(a.active_at), "ended_at": or(a.ended_at),
        "asked_by": or(a.asked_by), "granted_by": or(a.granted_by), "ended_by": or(a.ended_by), "missing": toWire(a.missing),
        "code": or(a.code), "code_until": or(a.code_until), "terms": or(a.terms), "crossed": or(a.crossed), "waiting": Json(waiting), "trouble": or(a.trouble)]);
}

// The messages written here that wait to go to the other company.
private long waitingFor(ref Call call, const Access a)
{
    long n;
    foreach (p; call.company.peerChats.peers())
        if (!p.server.isNull && !p.company.isNull && p.server.get == a.peer.server && p.company.get == a.peer.company) n += p.waiting;
    return n;
}

private Json done()
{
    auto j = Json.emptyObject;
    j["ok"] = true;
    return j;
}

// ── roles ──

/// The folders a role's sessions get, as the Roles page shows them.
struct FolderView
{
    string[] configured; /// as saved
    string[] available; /// those that still exist where they were granted
    string version_; /// sent back when saving, to show which list was edited
    string[] shared_; /// granted to every worker by the host
    string[] claude; /// what a Claude session may reach
    Nullable!(string[]) codex; /// what a Codex session may reach; null when its sandbox is off
}

struct ProjectName
{
    string slug, name;
}

struct RoleView
{
    PositionId id;
    string slug, title, description, role_prompt;
    PositionKind kind;
    string[] worker_models;
    string model;
    bool can_manage, cross_company_send;
    Nullable!long network;
    bool network_applies;
    ExhaustionMigration exhaustion_migration;
    WorkerModelPair[] worker_model_pairs;
    ModelChoices role_model_choices;
    string model_choices_version; /// what position_define takes back as expected_model_choices_version
    Nullable!CodexSandbox codex_sandbox;
    bool codex_sandbox_editable;
    CodexSandbox codex_sandbox_default;
    FolderView workdirs;
    string reports_to;
    Nullable!ProjectName project;
    string account;
    string[] occupants;
    long past; /// how many people have ever held the role
    MemoryEntry[] context;
    string[] expertise;
    RuntimeExplanation resolved; /// what a fresh worker in this role would run on
    RuntimeExplanation[string] by_account; /// the same, were each runnable account chosen
}

private WorkdirScope folderScope(string kind) => kind == "project" ? WorkdirScope.project : kind == "staff" ? WorkdirScope.worker : WorkdirScope.session;

// Whose list a route names: a project's slug, a person's handle, or a session's number, with or without its "S-".
private string folderOwner(string[] captures)
{
    import std.string : stripLeft;

    return captures[0] == "session" ? captures[1].stripLeft("S").stripLeft("-") : captures[1];
}

private Json folderList(WorkdirList list)
{
    import vibe.data.json : serializeToJson;

    return Json(["configured": serializeToJson(list.configured), "available": serializeToJson(list.available), "version": Json(list.version_)]);
}

/// The folders the host grants every worker.
string[] hostSharedFolders()
{
    import headcount.config : configured;

    return hostSharedFolders(configured("HARNESS_WORKER_WORKDIRS"));
}

/// ditto, as a setting gives them
string[] hostSharedFolders(string raw)
{
    import vibe.data.json : deserializeJson, parseJsonString;
    import headcount.company.roles : grantedFolders;

    if (raw is null) return null;
    string[] paths;
    try paths = deserializeJson!(string[])(parseJsonString(raw));
    catch (Exception) throw new Exception("worker_workdirs must be a JSON list of absolute folder paths.");
    return grantedFolders(paths);
}

/// What confined agents may read besides the system.
string[] agentReadable()
{
    import std.path : isAbsolute;
    import std.process : environment;
    import vibe.data.json : deserializeJson, parseJsonString;

    const raw = environment.get("HEADCOUNT_AGENT_READABLE", "");
    if (!raw.length) return null;
    string[] paths;
    try paths = deserializeJson!(string[])(parseJsonString(raw));
    catch (Exception) throw new Exception("agent_readable must be a JSON list of absolute paths.");
    foreach (path; paths)
        if (!path.isAbsolute) throw new Exception("agent_readable must be a JSON list of absolute paths.");
    return paths;
}

private FolderView folderView(RoleFolder[] granted, Nullable!CodexSandbox role)
{
    import std.algorithm : uniq;
    import std.file : exists, isDir;
    import headcount.company.context : realPath;

    FolderView view;
    view.configured = granted.map!(f => f.path).array;
    // A grant names its directory by its real path. One that vanished, or that a link now redirects, is skipped.
    view.available = view.configured.filter!((path) {
        try return path.exists && realPath(path) == path && path.isDir;
        catch (Exception) return false;
    }).array;
    view.version_ = Roles.foldersVersion(granted);
    view.shared_ = hostSharedFolders();
    foreach (path; view.shared_ ~ view.available)
        if (!view.claude.canFind(path)) view.claude ~= path;
    if (role.get(hostCodexSandbox()) != CodexSandbox.full) view.codex = view.claude;
    return view;
}

private RoleView roleView(Company company, Position p, bool sandboxEditable, Account[] runnable)
{
    RoleView view = {
        id: p.id, slug: p.slug, title: p.title, description: p.description, role_prompt: p.role_prompt, kind: p.kind,
        worker_models: p.workerModels, model: p.model.get(""), can_manage: p.can_manage, cross_company_send: p.cross_company_send, network: p.network, network_applies: true,
        exhaustion_migration: p.exhaustion_migration.get(ExhaustionMigration.off), worker_model_pairs: p.workerPairs,
        role_model_choices: company.roles.choices(Nullable!Position(p)), model_choices_version: Roles.modelsVersion(p), codex_sandbox: p.codex_sandbox, codex_sandbox_editable: sandboxEditable,
        codex_sandbox_default: hostCodexSandbox(), workdirs: folderView(company.roles.folders(p.id), p.codex_sandbox),
        reports_to: p.reports_to.isNull ? "" : company.org.position(p.reports_to.get).slug,
        account: p.account_id.isNull ? "" : company.accounts.get(p.account_id.get).name,
        occupants: company.org.occupants(p.id).map!(s => s.handle).array,
        past: company.db.get("SELECT COUNT(DISTINCT staff_id) n FROM seats WHERE position_id=?", p.id)["n"].get!long,
        context: company.memories.index(company.refer(p.id)), expertise: company.tags.of(company.refer(p.id)),
        resolved: company.runtimes.explain(Nullable!Staff.init, Nullable!Position(p)),
    };
    if (!p.project_id.isNull)
    {
        const project = company.projects.get(p.project_id.get);
        view.project = ProjectName(project.slug, project.name);
    }
    foreach (account; runnable)
    {
        auto chosen = p;
        chosen.account_id = account.id;
        chosen.model.nullify();
        view.by_account[account.name] = company.runtimes.explain(Nullable!Staff.init, Nullable!Position(chosen));
    }
    return view;
}

// ── tickets ──

/// A ticket as a list shows it.
struct TicketSummary
{
    string ref_;
    TicketKind kind;
    string title;
    Nullable!string label;
    string short_;
    TicketStatus status;
    Priority priority;
    bool blocked; /// by its own status or an open prerequisite
    Blocker[] blockers;
    Nullable!string assignee;
    bool assignee_paused;
    Nullable!string owner;
    Nullable!string due_at;
    string now, updated_at;
    long done, total; /// checklist items finished, and how many there are
    string[] tags;
}

/// A checkout Headcount made for an agent and has not removed.
struct Worktree
{
    string name, repo, branch, path;
    Nullable!string ticket;
    string base_ref, base, session, state, created_at;
}

/// A person's page: who they are, how they run, what they hold and what they have done lately.
Json personPage(Company company, StaffId viewer, string handle)
{
    import std.path : baseName;
    import std.string : replace;

    import headcount.agent : agentBackend, backendOf;
    import headcount.company.requests : RequestFilter;

    const s = company.org.staff(handle);
    auto sessions = company.sessions.recent(s.id);
    auto active = company.sessions.active(s.id);
    auto page = toWire(company.presence.of(s));
    page["pr_links"] = pullLinks(company, page);
    page["persona"] = toWire(s.persona);

    // The chat of just the two of them, the most recently used.
    const me = company.org.staff(viewer);
    auto dm = company.db.get("SELECT c.id FROM conversations c WHERE c.kind='chat'
        AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)
        AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)
        AND (SELECT COUNT(*) FROM conversation_members WHERE conversation_id=c.id)=2 ORDER BY c.updated_at DESC LIMIT 1", viewer, s.id);
    if (dm.type != Json.Type.object)
        dm = company.db.get("SELECT c.id FROM conversations c WHERE c.kind='chat' AND c.title IN (?,?) AND c.created_by IN (?,?)
            AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)
            AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)
            ORDER BY c.updated_at DESC LIMIT 1", "@" ~ me.handle ~ " ↔ @" ~ s.handle, "@" ~ s.handle ~ " ↔ @" ~ me.handle, viewer, s.id, viewer, s.id);
    page["dm"] = dm.type == Json.Type.object ? Json("C-" ~ dm["id"].get!long.to!string) : Json(null);

    // Their own settings, what those resolve to, and what other choices would give.
    page["model"] = s.model.get("");
    page["account"] = s.account_id.isNull ? "" : company.accounts.get(s.account_id.get).name;
    page["effort"] = toWire(s.effort);
    page["expertise"] = toWire(company.tags.of(company.refer(s.id)));
    auto runtime = company.runtimes.resolve(s);
    auto account = runtime.account.isNull ? company.accounts.fallback() : runtime.account;
    page["runtime"] = Json(["model": Json(runtime.model.get("")), "account": Json(account.isNull ? "" : account.get.name), "provider": Json(runtime.provider)]);
    page["asking"] = toWire(company.requests.list(RequestFilter(asker: s.id)));
    Json explained(Nullable!AccountId onAccount, Nullable!string model)
    {
        Staff as = s;
        as.account_id = onAccount;
        as.model = model;
        return toWire(company.runtimes.explain(Nullable!Staff(as)));
    }

    page["resolved"] = explained(s.account_id, s.model);
    page["fallback"] = explained(Nullable!AccountId.init, Nullable!string.init);
    auto byAccount = Json.emptyObject;
    foreach (a; company.accounts.all)
        if (backendOf(a).runnable(a.kind)) byAccount[a.name] = explained(Nullable!AccountId(a.id), Nullable!string.init);
    page["by_account"] = byAccount;
    if (active.isNull) page["active"] = null;
    else
    {
        const a = active.get;
        auto now = Json.emptyObject;
        now["session"] = "S-" ~ a.id.to!string;
        now["status"] = cast(string) a.status;
        now["started"] = a.sdk_session_id.get("").length > 0;
        now["provider"] = a.runtime.get("claude");
        now["account"] = a.account_id.isNull ? Json(null) : Json(company.accounts.get(a.account_id.get).name);
        now["model"] = toWire(a.model);
        now["effort"] = toWire(company.sessions.effort(a));
        page["active"] = now;
    }
    page["reports_to"] = Json(company.org.managersOf(s).map!(x => Json(x.handle)).array);
    page["reports"] = Json(company.org.reportsOf(s).map!(x => Json(x.handle)).array);

    // Memory: the index only. A body is fetched when it is opened.
    auto memory = active.isNull ? company.memories.indexFor(s.id)
        : company.memories.indexFor(s.id, active.get.ticket_id.get(TicketId.init), active.get.position_id.get(PositionId.init));
    auto context = Json.emptyObject;
    context["personal"] = toWire(memory.personal);
    context["positions"] = Json(memory.roles.map!(r => Json(["slug": Json(r.slug), "title": Json(r.title), "notes": toWire(r.entries)])).array);
    context["projects"] = Json(memory.projects.map!(p => Json(["slug": Json(p.slug), "name": Json(p.name), "notes": toWire(p.entries)])).array);
    page["context"] = context;
    page["system_prompt"] = null;
    if (s.kind == StaffKind.agent)
    {
        // What the session in progress is told, else the last one, else what a first one would be.
        Session next = {staff_id: s.id};
        if (!active.isNull) next = active.get;
        else if (sessions.length) next = sessions[0];
        // Their own settings beside what their role gives and what comes of both. "network" is the line that says it in words.
        auto role = company.startup.roleOf(next, s);
        const may = accessOf(s, role), given = accessOf(Staff.init, role);
        const by = agentBackend(next.runtime.isNull ? runtime.provider : next.runtime.get);
        page["codex_sandbox"] = toWire(s.codex_sandbox);
        page["codex_sandbox_default"] = toWire(given.shell.asked.get(given.shell.host));
        page["codex_sandbox_effective"] = toWire(may.shell.asked.get(may.shell.host));
        page["codex_sandbox_editable"] = company.org.canManageCodexSandbox(me);
        page["network_own"] = may.own ? Json(may.network.get) : Json(null);
        page["network_default"] = given.network.get(true);
        page["network_effective"] = by is null ? may.network.get(true) : by.network(may).on;
        try page["system_prompt"] = company.startup.guidance(next, s, company.workdirs.workspace(next));
        catch (Exception e) page["system_prompt"] = "(The system prompt cannot be rendered: " ~ e.msg ~ ")";
    }
    page["sessions"] = Json(sessions.map!(x => toWire(company.sessions.view(x))).array);
    page["tickets"] = toWire(summariesOf(company, company.tickets.lookup(TicketQuery(assignee: s.handle, open_only: true))));
    page["owned"] = toWire(summariesOf(company, company.tickets.lookup(TicketQuery(owner: s.handle, open_only: true))));

    static struct Row
    {
        string path, branch, base_ref, base, created_at, repo_id;
        Nullable!string repo;
        Nullable!TicketId ticket_id;
        SessionId session_id;
        bool removing;
    }

    page["worktrees"] = toWire(company.db.list!Row("SELECT w.*, r.name AS repo,
            EXISTS (SELECT 1 FROM managed_worktree_ops o WHERE o.worktree_id=w.id AND o.op='remove' AND o.state='pending') AS removing
        FROM managed_worktrees w LEFT JOIN forge_account_repositories r ON r.account_id=w.account_id AND r.repo_id=w.repo_id
        WHERE w.staff_id=? AND w.removed_at IS NULL ORDER BY w.id", s.id)
        .map!(w => Worktree(w.path.replace("\\", "/").baseName, w.repo.get("repository " ~ w.repo_id), w.branch, w.path,
            w.ticket_id.isNull ? Nullable!string.init : Nullable!string("T-" ~ w.ticket_id.get.to!string), w.base_ref, w.base, "S-" ~ w.session_id.to!string,
            w.removing ? "removing" : "active", w.created_at)).array);
    return page;
}

// The sessions that a provider's safety stop holds and whose agents answer to this person, directly or through others.
private Json stopsFor(Company company, const Staff me)
{
    auto stops = Json.emptyArray;
    foreach (s; company.db.list!Session(`SELECT * FROM sessions WHERE status IN ('idle','queued') AND switch_json LIKE '%"provider_stop"%' ORDER BY id`))
    {
        const stop = providerStop(s), who = company.org.staff(s.staff_id), person = company.org.nearestHuman(who);
        if (stop.isNull || person.isNull || person.get.id != me.id) continue;
        auto row = toWire(stop.get);
        row["staff"] = who.handle;
        stops ~= row;
    }
    return stops;
}

TicketSummary summaryOf(Company company, const Ticket t) => summariesOf(company, [t])[0];

/// Summaries of many tickets. What they need from other tables is read once for all of them, not once each.
TicketSummary[] summariesOf(Company company, const Ticket[] tickets)
{
    import std.array : join;

    if (!tickets.length) return null;
    static struct Person
    {
        string handle;
        bool paused;
    }

    static struct Checks
    {
        long done, total;
    }

    Person[StaffId] people;
    Checks[TicketId] checks;
    string[][TicketId] tags;
    StaffId[] staff;
    foreach (t; tickets)
        foreach (id; [t.assignee_id, t.owner_id])
            if (!id.isNull && !staff.canFind(id.get)) staff ~= id.get;
    const ids = tickets.map!(t => t.id.to!string).join(",");
    if (staff.length)
        foreach (r; company.db.all("SELECT id, handle, status FROM staff WHERE id IN (" ~ staff.map!(id => id.to!string).join(",") ~ ")"))
            people[StaffId(r["id"].get!long)] = Person(r["handle"].get!string, r["status"].get!string == StaffStatus.paused);
    foreach (r; company.db.all("SELECT owner_id, COALESCE(SUM(state='done'),0) done, COUNT(*) total FROM items
        WHERE owner_type='ticket' AND state<>'struck' AND owner_id IN (" ~ ids ~ ") GROUP BY owner_id"))
        checks[TicketId(r["owner_id"].get!long)] = Checks(r["done"].get!long, r["total"].get!long);
    foreach (r; company.db.all("SELECT entity_id, name FROM taggings JOIN tags ON tag_id=tags.id WHERE entity_type='ticket' AND entity_id IN (" ~ ids ~ ") ORDER BY name"))
        tags[TicketId(r["entity_id"].get!long)] ~= r["name"].get!string;

    Nullable!string handle(Nullable!StaffId id) => id.isNull ? Nullable!string.init : Nullable!string("@" ~ people[id.get].handle);
    TicketSummary[] summaries;
    foreach (t; tickets)
    {
        const c = checks.get(t.id, Checks.init);
        TicketSummary s = {
            ref_: "T-" ~ t.id.to!string, kind: t.kind, title: t.title, label: t.label, short_: shortLabel(t.title, t.label), status: t.status, priority: t.priority,
            assignee: handle(t.assignee_id), assignee_paused: !t.assignee_id.isNull && people[t.assignee_id.get].paused,
            owner: handle(t.owner_id), due_at: t.due_at, now: t.now, updated_at: t.updated_at, done: c.done, total: c.total, tags: tags.get(t.id, null),
        };
        s.blockers = company.tickets.blockers(t);
        s.blocked = s.blockers.length > 0;
        summaries ~= s;
    }
    return summaries;
}

// The pull requests of the ticket a person is on, from their row; none for a person who has left.
private Json pullLinks(Company company, const Json row)
{
    const ticket = row["ticket"];
    if (row["kind"] != Json("agent") || row["status"] == Json("retired") || ticket.type != Json.Type.string) return Json.emptyArray;
    return toWire(company.pullStates.of(TicketId(ticket.get!string[2 .. $].to!long), nowMs()));
}

private long nowMs()
{
    import std.datetime.systime : Clock;

    return Clock.currStdTime / 10_000 - 62_135_596_800_000;
}

/**
 * A ticket as its page shows it: the summary, then everything attached to the ticket.
 */
Json ticketPage(Company company, StaffId reader, TicketId id, long logLines)
{
    const t = company.tickets.get(id);
    auto page = toWire(summaryOf(company, t));
    page["brief"] = toWire(t.brief);
    page["result"] = toWire(t.result);
    page["spend"] = toWire(company.spend.of(company.refer(id)));
    page["created_at"] = t.created_at;
    page["sign_off"] = toWire(company.reviews.signOff(id));
    const blockers = company.tickets.blockers(t);
    page["blocked"] = blockers.length > 0;
    page["blockers"] = toWire(blockers);
    page["review"] = company.reviews.any(id) ? toWire(company.reviews.get(id)) : Json(null);
    page["project"] = t.project_id.isNull ? Json(null) : Json("P:" ~ company.projects.get(t.project_id.get).slug);
    page["milestone"] = t.milestone_id.isNull ? Json(null) : Json("M-" ~ t.milestone_id.get.to!string);
    Json other(Nullable!TicketId which) => which.isNull ? Json(null) : toWire(summaryOf(company, company.tickets.get(which.get)));
    page["parent"] = other(t.parent_id);
    page["origin"] = other(t.origin_ticket_id);
    page["items"] = Json(company.tickets.itemsOf(company.refer(id)).map!((i) {
        auto item = Json.emptyObject;
        item["id"] = i.id.toJson;
        item["kind"] = cast(string) i.kind;
        item["text"] = i.text;
        item["state"] = cast(string) i.state;
        item["outcome"] = toWire(i.outcome);
        item["sub"] = other(i.sub_ticket_id);
        return item;
    }).array);
    page["depends_on"] = toWire(summariesOf(company, company.tickets.dependencies(id)));
    page["command_results"] = Json(company.evidence.of(id).map!((r) {
        auto row = toWire(r);
        row["by"] = company.org.handleOf(Nullable!StaffId(r.staff_id));
        try row["tail"] = company.evidence.tail(r.id);
        catch (Exception e) row["tail"] = "(The output cannot be read: " ~ e.msg ~ ")";
        return row;
    }).array);
    page["workdirs"] = t.workdirs.length ? parseJsonString(t.workdirs) : Json.emptyArray;
    page["pr_repo"] = t.project_id.isNull ? Json(null) : toWire(company.pullStates.soleRepository(t.project_id.get));
    const pulls = company.pullStates.of(id, nowMs());
    page["code_refs"] = Json(company.codeRefs.of(id).map!((r) {
        auto row = toWire(r);
        auto target = r.target;
        row["label"] = target.label;
        target.branch.nullify();
        auto shown = pulls.filter!(p => p.url.toLower == r.pr_url.get("").toLower);
        row["pr_label"] = shown.empty ? target.label[1 .. $ - 1] : shown.front.label;
        row["branch_url"] = toWire(r.target.branchUrl);
        return row;
    }).array);
    page["can_edit_code_refs"] = company.codeRefs.mayEdit(id, reader);
    const issue = company.ticketIssues.of(id);
    page["forge_issue"] = issue.isNull ? Json(null) : Json(["repo_id": Json(issue.get.repository), "issue_number": Json(issue.get.number), "issue_url": Json(issue.get.url)]);
    page["links"] = Json(company.db.all("SELECT to_type AS t, to_id AS i, note FROM links WHERE from_type='ticket' AND from_id=?
        UNION SELECT from_type, from_id, note FROM links WHERE to_type='ticket' AND to_id=?", id, id).map!((l) {
        const linked = company.refer(enumOf!Entity(l["t"].get!string), l["i"].get!long);
        auto row = Json.emptyObject;
        row["ref"] = company.links.label(linked);
        row["title"] = titleOf(company, linked);
        row["note"] = l["note"];
        return row;
    }).array);
    auto log = Json.emptyObject;
    log["total"] = company.db.get("SELECT COUNT(*) n FROM ticket_log WHERE ticket_id=?", id)["n"];
    auto entries = company.db.all("SELECT l.created_at AS at, '@' || s.handle AS by, l.body FROM ticket_log l JOIN staff s ON s.id=l.author_id
        WHERE ticket_id=? ORDER BY l.id DESC LIMIT ?", id, logLines);
    import std.algorithm : reverse;

    reverse(entries);
    log["entries"] = Json(entries);
    page["log"] = log;
    return page;
}

/// The title of a thing a link names, for the kinds that have one; null otherwise.
private Json titleOf(Company company, Ref r)
{
    string table;
    switch (r.kind)
    {
    case Entity.ticket: table = "tickets"; break;
    case Entity.conversation: table = "conversations"; break;
    case Entity.article: table = "kb_articles"; break;
    case Entity.vault: table = "vault"; break;
    default: return Json(null);
    }
    auto row = company.db.get("SELECT title FROM " ~ table ~ " WHERE id=?", r.row);
    return row.type == Json.Type.object && row["title"].type == Json.Type.string ? row["title"] : Json(null);
}

// ── the routes ──

private long count(ref Call call, string name, long otherwise)
{
    auto raw = name in call.query;
    if (raw is null) return otherwise;
    if ((*raw).matchFirst(ctRegex!`^\d{1,9}$`).empty) fail("Invalid " ~ name);
    return (*raw).to!long;
}

/**
 * The label and title of each ticket a transcript mentions as `T-n`, keyed by that reference, so the
 * client can show what a reference means without asking for every ticket. Bounded: long transcripts are
 * scanned up to a limit, and only so many tickets are named.
 */
Json ticketRefs(Company company, const Message[] messages)
{
    import std.regex : matchAll;

    enum MAX_TEXT = 1_000_000, MAX_TICKETS = 256;
    TicketId[] ids;
    size_t scanned;
    scan: foreach (m; messages)
    {
        if (m.author.canFind(':')) continue; // written in another company: its references are that company's
        const text = m.body.length > MAX_TEXT - scanned ? m.body[0 .. MAX_TEXT - scanned] : m.body;
        scanned += text.length;
        foreach (hit; text.matchAll(ctRegex!`\bT-([1-9]\d{0,15})\b`))
        {
            // A reference cut off by the limit may be the start of a longer number.
            if (text.length < m.body.length && hit.pre.length + hit.hit.length == text.length) continue;
            const id = TicketId(hit[1].to!long);
            if (!ids.canFind(id)) ids ~= id;
            if (ids.length == MAX_TICKETS) break scan;
        }
        if (scanned == MAX_TEXT) break;
    }
    auto refs = Json.emptyObject;
    foreach (t; company.tickets.titles(ids))
    {
        auto entry = Json.emptyObject;
        entry["short"] = shortLabel(t.title, t.label);
        entry["title"] = t.title;
        refs["T-" ~ t.id.to!string] = entry;
    }
    return refs;
}

private Nullable!long messageId(ref Call call, string name)
{
    auto raw = name in call.query;
    if (raw is null) return Nullable!long.init;
    if ((*raw).matchFirst(ctRegex!`^[1-9]\d{0,15}$`).empty || !isSafeInteger((*raw).to!long)) fail("Invalid " ~ name);
    return Nullable!long((*raw).to!long);
}

private long windowCount(ref Call call, string name)
{
    if (call.query[name].matchFirst(ctRegex!`^\d{1,3}$`).empty) fail("Invalid " ~ name);
    return call.query[name].to!long;
}

/// The routes, in the order they are matched.
Route[] companyRoutes()
{
    return [
        reading(ctRegex!`^/api/company-guidance$`, (ref Call call) {
            managersOnly(call, "read company startup guidance");
            auto guidance = call.company.kb.startupGuidance();
            auto view = Json.emptyObject;
            view["exists"] = !guidance.isNull;
            view["company"] = Json(null);
            if (!guidance.isNull)
            {
                view["company"] = Json.emptyObject;
                view["company"]["name"] = guidance.get.company_name;
                view["company"]["text"] = guidance.get.company_text;
            }
            view["can_edit"] = true;
            view["projects"] = call.company.db.all("SELECT slug,startup_guidance AS text FROM projects ORDER BY slug");
            return view;
        }),
        reading(ctRegex!`^/api/review-criteria$`, (ref Call call) {
            managersOnly(call, "read review criteria settings");
            return toWire(call.company.kb.reviewCriteria());
        }),
        // Those who have retired. There are ever more of them and a client seldom shows them, so `/api/state?retired=0` leaves them out.
        reading(ctRegex!`^/api/retired$`, (ref Call call) => personRows(call.company, call.company.presence.everyone(true))),
        // Everything the client's frame shows: who is here, what each is doing, and what needs the caller.
        reading(ctRegex!`^/api/state$`, (ref Call call) {
            import headcount.company.events : BROADCAST_TYPE;
            import headcount.company.requests : RequestFilter;

            auto company = call.company;
            const me = company.org.staff(call.staff);
            auto state = Json.emptyObject;
            state["can_import_session"] = company.workdirs.mayManage(call.staff);
            state["host"] = company.presence.hostAlive();
            // Workers can be spawned only where something runs them.
            state["worker_controls"] = state["host"];
            state["can_pause"] = call.principal.is_server_admin && company.org.canManage(me);
            auto hold = company.db.get("SELECT h.paused_at, s.handle AS paused_by, h.confirmed_at FROM host_hold h JOIN staff s ON s.id=h.paused_by WHERE h.singleton=1");
            state["host_paused"] = hold.type == Json.Type.object ? hold : Json(null);
            state["running_turns"] = company.db.get("SELECT COUNT(*) AS n FROM sessions WHERE status='running'")["n"];
            // Asked per active agent, so that the notices are found through their index and not by reading them all.
            state["waiting_on_host"] = company.db.get(`SELECT (SELECT COUNT(*) FROM notices n JOIN events e ON e.id=n.event_id
                WHERE n.delivered_at IS NULL AND e.type<>? AND n.staff_id IN (SELECT id FROM staff WHERE kind='agent' AND status='active'))
                + (SELECT COUNT(*) FROM sessions WHERE status='queued') AS n`, BROADCAST_TYPE)["n"];
            // A queued agent waits for a place when none is free, and otherwise is about to start.
            state["places"] = company.presence.places is null ? Json(null) : toWire(company.presence.places());
            state["me"] = me.handle;
            state["server_admin"] = call.principal.is_server_admin;
            state["unread"] = company.events.inbox(call.staff).length;
            state["decisions"] = toWire(company.requests.list(RequestFilter(to: call.staff)));
            state["provider_stops"] = stopsFor(company, me);
            state["accounts"] = Json(company.accounts.all.map!((a) {
                const view = company.accounts.view(a);
                const held = company.accounts.pause(a);
                auto row = Json.emptyObject;
                row["name"] = view.name;
                row["provider"] = view.provider;
                row["runnable"] = view.runnable;
                row["ok"] = view.usage.isNull ? Json(null) : Json(view.usage.get.ok);
                row["windows"] = view.usage.isNull ? Json.emptyArray : toWire(view.usage.get.windows);
                row["unavailable"] = view.usage.isNull ? Json.emptyArray : toWire(view.usage.get.unavailable);
                row["error"] = view.usage.isNull ? Json(null) : toWire(view.usage.get.error);
                row["paused_until"] = held.isNull ? Json(null) : Json(held.get.until);
                row["paused_reason"] = held.isNull || !held.get.reason.length ? Json(null) : Json(held.get.reason);
                return row;
            }).array);
            state["staff"] = personRows(company, call.query.get("retired", "1") == "0" ? company.presence.everyone(false) : company.presence.everyone);
            state["pr_repos"] = Json(company.db.all(`SELECT DISTINCT r.name FROM forge_project_repositories p
                JOIN forge_account_repositories r USING (account_id,repo_id) ORDER BY r.name`).map!(r => r["name"]).array);
            auto roles = company.org.positions;
            state["org"] = Json(roles.map!((p) {
                auto node = Json.emptyObject;
                node["slug"] = p.slug;
                node["title"] = p.title;
                node["kind"] = cast(string) p.kind;
                auto above = roles.filter!(x => !p.reports_to.isNull && x.id == p.reports_to.get);
                node["reports_to"] = above.empty ? Json(null) : Json(above.front.slug);
                return node;
            }).array);
            state["retired"] = company.db.get("SELECT COUNT(*) n FROM staff WHERE status='retired' AND deleted_at IS NULL")["n"];
            state["stopped"] = company.presence.stopped();
            return state;
        }),
        reading(ctRegex!`^/api/positions$`, (ref Call call) {
            auto company = call.company;
            const editable = company.org.canManageCodexSandbox(company.org.staff(call.staff));
            auto runnable = company.accounts.all.filter!(a => company.accounts.view(a).runnable).array;
            return toWire(company.org.positions.map!(p => roleView(company, p, editable, runnable)).array);
        }),
        writing(ctRegex!`^/api/positions/([\w-]+)/workdirs$`, (ref Call call) {
            import vibe.data.json : deserializeJson;

            if (call.body.type != Json.Type.object || call.body["folders"].type != Json.Type.array || call.body["version"].type != Json.Type.string)
                fail("Additional folders must be a list of up to 64 absolute directory paths.");
            string[] folders;
            foreach (folder; call.body["folders"])
            {
                if (folder.type != Json.Type.string) fail("Additional folders must be a list of up to 64 absolute directory paths.");
                folders ~= folder.get!string;
            }
            auto saved = call.company.roles.saveFolders(call.captures[0], folders, call.body["version"].get!string);
            return toWire(folderView(saved, call.company.org.position(call.captures[0]).codex_sandbox));
        }),
        // Memories: `scope` is me, @handle, P:<project> or a role; with `key`, one memory's body.
        reading(ctRegex!`^/api/memory$`, (ref Call call) {
            const me = call.company.org.staff(call.staff), scopeName = call.query.get("scope", "me");
            if (auto key = "key" in call.query) return toWire(call.company.memories.get(me, scopeName, *key));
            return toWire(call.company.memories.scopeIndex(me, scopeName));
        }),
        reading(ctRegex!`^/api/conversation-page$`, (ref Call call) {
            ConversationPage page = {member: call.staff, mode: enumOf!IndexMode(call.query.get("mode", "mine")), query: call.query.get("query", ""),
                cursor: call.query.get("cursor", ""), limit: count(call, "limit", 40)};
            if (call.query.get("status", "").length) page.status = enumOf!ConversationStatus(call.query["status"]);
            return toWire(call.company.conversations.page(page));
        }),
        reading(ctRegex!`^/api/conversations$`, (ref Call call) {
            ConversationFilter filter = {reader: call.staff, member: call.query.get("mine", "") == "1" ? call.staff : StaffId.init, limit: 100};
            return toWire(call.company.conversations.list(filter));
        }),
        reading(ctRegex!`^/api/conversation/C?-?(\d{1,15})$`, (ref Call call) {
            const id = ConversationId(call.captures[0].to!long), before = messageId(call, "before_id"), around = messageId(call, "around_id");
            ReadOptions opts = {trackRead: call.mayWrite};
            if (!around.isNull)
            {
                if (!before.isNull) fail("around_id cannot be combined with before_id");
                opts.around_id = MessageId(around.get);
                if ("before" in call.query) opts.before = windowCount(call, "before");
                if ("after" in call.query) opts.after = windowCount(call, "after");
            }
            else
            {
                if ("before" in call.query || "after" in call.query) fail("before and after counts need around_id");
                opts.limit = 200;
                if (!before.isNull) opts.before_id = MessageId(before.get);
            }
            const transcript = call.company.conversations.view(id, call.staff, opts);
            auto reply = toWire(transcript);
            reply["spend"] = toWire(call.company.spend.of(call.company.refer(id)));
            reply["ticket_refs"] = ticketRefs(call.company, transcript.messages);
            return reply;
        }),
        reading(ctRegex!`^/api/ticket/T?-?(\d{1,15})$`, (ref Call call) => ticketPage(call.company, call.staff, TicketId(call.captures[0].to!long), 200)),
        reading(ctRegex!`^/api/tickets$`, (ref Call call) {
            if (call.query.get("filters", "") == "1")
            {
                TicketPage page = {reader: call.staff, states: call.queryAll.get("state", null), tags: call.queryAll.get("tag", null),
                    project: call.query.get("project", ""), cursor: call.query.get("cursor", "")};
                if (auto limit = "limit" in call.query)
                {
                    if ((*limit).matchFirst(ctRegex!`^\d{1,3}$`).empty) fail("Ticket page limit must be an integer from 1 to 200.");
                    page.limit = (*limit).to!long;
                }
                const found = call.company.tickets.page(page);
                auto reply = Json.emptyObject;
                reply["tickets"] = toWire(summariesOf(call.company, found.tickets));
                reply["total"] = found.total;
                reply["limit"] = found.limit;
                reply["next_cursor"] = toWire(found.next_cursor);
                reply["as_of"] = found.as_of;
                reply["consistency"] = "live";
                reply["order"] = "due date, priority, ticket id";
                reply["scope"] = Json(["project": toWire(found.project)]);
                reply["states"] = toWire(found.states);
                reply["tags"] = toWire(found.tags);
                return reply;
            }
            TicketQuery query = {open_only: call.query.get("all", "") != "1", limit: 200};
            return toWire(summariesOf(call.company, call.company.tickets.lookup(query)));
        }),
        reading(ctRegex!`^/api/session/S?-?(\d+)$`, (ref Call call) {
            auto company = call.company;
            const session = company.sessions.get(SessionId(call.captures[0].to!long));
            auto page = toWire(company.sessions.view(session));
            // Where it runs is shown only to those who may read what it did, and only while the folder is still its own.
            const lives = session.status != SessionStatus.done && session.home_dir.get("").length;
            page["home"] = company.sessions.mayReadRecord(call.staff, session) && lives ? toWire(session.home_dir) : Json(null);
            // Every folder it works in, its home first, for those who may read the lists these come from.
            page["folders"] = company.workdirs.mayManage(call.staff) && lives ? toWire(company.workdirs.workspace(session).writable) : Json(null);
            page["progress"] = toWire(company.activity.progress(session));
            return page;
        }),
        reading(ctRegex!`^/api/session/S?-?(\d+)/log$`, (ref Call call) {
            long tail = 300;
            try tail = call.query.get("tail", "300").to!long;
            catch (Exception)
            {
            }
            return toWire(call.company.sessions.log(SessionId(call.captures[0].to!long), tail));
        }),
        // A person lets a session go on that a safety stop holds, or that failed: as it was, or on the model and account they name.
        writing(ctRegex!`^/api/session/S?-?(\d+)/continue$`, (ref Call call) {
            const sent = call.body;
            Nullable!string named(string key) => sent.type == Json.Type.object && sent[key].type == Json.Type.string ? Nullable!string(sent[key].get!string) : Nullable!string.init;
            return Json(["told": Json(call.company.control.carryOn(call.staff, SessionId(call.captures[0].to!long), named("model"), named("account"), named("effort")))]);
        }),
        // What a session's record shows, newest last. A turn in progress is in it: the host takes in what the turn writes as it goes.
        reading(ctRegex!`^/api/session/S?-?(\d+)/record$`, (ref Call call) {
            const session = call.company.sessions.get(SessionId(call.captures[0].to!long));
            const version_ = call.company.records.size(session.id.value).to!string ~ ".0";
            if (call.query.get("since", null) == version_) return Json(["unchanged": Json(true), "version": Json(version_)]);
            long tail = 400;
            try tail = call.query.get("tail", "400").to!long;
            catch (Exception) {}
            const most = cast(size_t)(tail < 0 ? 0 : tail);
            call.company.records.ahead(session.id.value, most);
            const shown = call.company.records.recent(session.id.value, most);
            auto entries = Json.emptyArray;
            foreach (i, t; shown.entries)
            {
                const marker = t.kind == Turnlet.Kind.marker;
                auto entry = Json(["n": Json(shown.total - shown.entries.length + i + 1), "kind": Json(marker ? t.name : t.kind.to!string), "role": Json(t.role),
                    "name": t.kind == Turnlet.Kind.text ? Json(null) : Json(t.name), "text": Json(t.text)]);
                // What the host did is told in full, so that a page can word it its own way. One that knows no markers takes it for a tool's result, and needs its name.
                if (marker)
                    foreach (string key, value; parseJsonString(t.content))
                        if (!key.among("type", "nid", "before")) entry[key] = value;
                entries ~= entry;
            }
            return Json(["total": Json(shown.total), "version": Json(version_), "entries": entries, "live": Json(null)]);
        }),
        // A session's notices as the asker may see them: those waiting, and those its backend received, each placed in the record once it is there.
        reading(ctRegex!`^/api/session/S?-?(\d+)/notices$`, (ref Call call) {
            import headcount.company.events : Events;

            Events.NoticeQuery opts = {state: call.query.get("state", ""), since: call.query.get("since", "")};
            if (auto limit = "limit" in call.query)
            {
                try opts.limit = (*limit).to!long;
                catch (Exception) opts.limit = -1;
            }
            call.company.records.ahead(call.captures[0].to!long);
            return call.company.events.sessionNotices(call.staff, SessionId(call.captures[0].to!long), opts);
        }),
        // Sessions somebody ran by hand in a vendor's client, and taking one in for a new worker.
        reading(ctRegex!`^/api/session-import/accounts$`, (ref Call call) => call.company.imports.accounts(call.staff)),
        // cache=1 answers at once from what was last found; refresh=1 also asks the client again.
        reading(ctRegex!`^/api/session-import/list$`, (ref Call call) {
            auto imports = call.company.imports;
            const account = call.query.get("account", ""), query = call.query.get("q", ""), grouped = call.query.get("group_titles", "") == "1";
            if (call.query.get("cache", "") != "1") return toWire(imports.list(call.staff, account, query, grouped));
            const answer = imports.cached(call.staff, account, query, grouped, call.query.get("refresh", "") == "1");
            auto shown = Json(["sessions": toWire(answer.sessions), "refreshing": Json(answer.refreshing)]);
            if (answer.refresh_error.length) shown["refresh_error"] = answer.refresh_error;
            return shown;
        }),
        writing(ctRegex!`^/api/session-import$`, (ref Call call) {
            import headcount.company.imports : Launch, Taking;

            enum INCOMPLETE = "Choose a session, confirm its working folder and enter a worker name.";
            const b = call.body;
            if (b.type != Json.Type.object || b["confirmed"].type != Json.Type.bool_ || !b["confirmed"].get!bool) fail(INCOMPLETE);
            string field(string name, size_t max)
            {
                import std.string : strip;

                if (b[name].type != Json.Type.string) fail(INCOMPLETE);
                const value = b[name].get!string.strip;
                if (!value.length || value.length > max) fail(INCOMPLETE);
                return value;
            }

            Taking wanted = {position: field("position", 80), name: field("name", 80), handle: field("handle", 80), account: field("account", 80), id: field("id", 180),
                profile: field("profile", 64), cwd: field("cwd", 1024)};
            const launch = field("launch", 8);
            if (launch != "original" && launch != "home") fail(INCOMPLETE);
            wanted.launch = cast(Launch) launch;
            if (b["memories"].type != Json.Type.undefined)
            {
                import headcount.company.imports : NotesWanted;

                const m = b["memories"];
                if (m.type != Json.Type.object || m["scope"].type != Json.Type.string || !m["scope"].get!string.length || m["scope"].get!string.length > 120) fail(INCOMPLETE);
                wanted.memories = NotesWanted(m["scope"].get!string, noteKeys(m["keys"], INCOMPLETE));
            }
            return toWire(call.company.imports.take(call.staff, wanted));
        }),
        // The memories Claude Code keeps for a project: of a session about to be taken in, or by themselves from a project's settings.
        writing(ctRegex!`^/api/session-import/memories$`, (ref Call call) {
            enum WANTED = "Choose a Claude session first.";
            const b = call.body;
            return toWire(call.company.imports.sessionNotes(call.staff, textIn(b, "account", 80, WANTED), textIn(b, "cwd", 1024, WANTED), textIn(b, "position", 80, WANTED),
                b["scope"].type == Json.Type.undefined ? null : textIn(b, "scope", 120, WANTED)));
        }),
        writing(ctRegex!`^/api/claude-memories/(folders|preview|import)$`, (ref Call call) {
            enum WANTED = "Choose a Claude account and project folder.", ACCOUNT = "Choose a Claude account.";
            const b = call.body;
            auto imports = call.company.imports;
            if (call.captures[0] == "folders") return Json(["folders": toWire(imports.noteFolders(call.staff, textIn(b, "account", 80, ACCOUNT), textIn(b, "project", 80, ACCOUNT)))]);
            const account = textIn(b, "account", 80, WANTED), folder = textIn(b, "folder", 255, WANTED), into = textIn(b, "scope", 120, WANTED);
            if (call.captures[0] == "preview") return toWire(imports.previewNotes(call.staff, account, folder, into));
            if (b["keys"].type == Json.Type.undefined) fail("Preview the memories before importing them.");
            auto done = toWire(imports.takeNotes(call.staff, account, folder, into, noteKeys(b["keys"], WANTED)));
            done["folder"] = folder;
            return done;
        }),
        // Access between this company and others. Whoever manages it, signed in at a browser, asks, checks, grants and
        // ends: an agent cannot, nor can an access token.
        Route("GET", cast(Regex!char) ctRegex!`^/api/access$`, (ref Call call) {
            auto pairs = pairsOf(call);
            const us = call.company.uid, address = pairs.ownAddress;
            Json[] list;
            foreach (a; pairs.list(us)) list ~= accessJson(a, waitingFor(call, a));
            // The other companies this one has chats with, with access to them or not, and how much waits to go to each: never whose chats or what is in them.
            Json[] chats;
            foreach (p; call.company.peerChats.peers())
                // Certain: the server knows which company those chats are with, and what waits goes to it once there is access. Of the rest nothing ever goes.
                chats ~= Json(["name": Json(p.name), "server": p.server.isNull ? Json(null) : Json(p.server.get), "company": p.company.isNull ? Json(null) : Json(p.company.get),
                    "certain": Json(!p.server.isNull && !p.company.isNull), "paired": Json(p.paired), "chats": Json(p.chats), "waiting": Json(p.waiting), "since": p.since.isNull ? Json(null) : Json(p.since.get)]);
            return Json(["server": Json(pairs.serverId), "company": Json(us), "address": address.length ? Json(address) : Json(null), "operations": toWire(OPERATIONS.dup),
                "access": Json(list), "chats": Json(chats)]);
        }, 0, null, true),
        // What one of the company's people carries to the other server, or reads for a check there. None of it is secret.
        reading(ctRegex!`^/api/access/([0-9a-f-]{36})$`, (ref Call call) {
            membersOnly(call);
            const c = pairsOf(call).carried(call.company.uid, call.captures[0]);
            static Json side(const Party p, string address)
                => Json(["server": Json(p.server), "company": Json(p.company), "address": address.length ? Json(address) : Json(null)]);
            return Json(["record": Json(c.record), "self": side(c.self, c.selfAddress), "other": side(c.other, c.otherAddress)]);
        }),
        // Whoever belongs to the company may lay another one's request before it. That allows nothing.
        Route("POST", cast(Regex!char) ctRegex!`^/api/access/deliver$`, (ref Call call) {
            membersOnly(call);
            return Json(["delivered": Json(pairsOf(call).deliver(call.company.uid, byOf(call), textOr(call.body, "record")))]);
        }, 16_384),
        Route("POST", cast(Regex!char) ctRegex!`^/api/access/(ask|check|grant|refuse|withdraw|end|text|open|drop)$`, (ref Call call) {
            auto pairs = pairsOf(call);
            const us = call.company.uid, by = byOf(call), request = textOr(call.body, "request");
            Json entry(const Access a) => Json(["access": accessJson(a, waitingFor(call, a))]);
            string[] wanted(string which)
            {
                string[] words;
                if (call.body.type != Json.Type.object || call.body["permissions"].type != Json.Type.object) return words;
                const list = call.body["permissions"][which];
                if (list.type == Json.Type.array)
                    foreach (i; 0 .. list.length) words ~= list[i].type == Json.Type.string ? list[i].get!string : "";
                return words;
            }

            bool again;
            const code = textOr(call.body, "code");
            switch (call.captures[0])
            {
            case "ask":
                {
                    if (call.body.type != Json.Type.object) fail("Say which company to ask, and for what.");
                    const made = pairs.ask(us, by, Party(textOr(call.body["to"], "server"), textOr(call.body["to"], "company")), wanted("ours"), wanted("theirs"), textOr(call.body, "name"), again);
                    return Json(["access": accessJson(made, waitingFor(call, made)), "again": Json(again)]);
                }
            case "check":
                return entry(code.length ? pairs.checkCode(us, by, request, textOr(call.body, "terms"), code)
                    : pairs.check(us, by, request, textOr(call.body, "terms"), textOr(call.body, "record"), textOr(call.body, "address")));
            case "grant":
                return entry(pairs.grant(us, by, request, textOr(call.body, "terms"), textOr(call.body, "name")));
            case "text":
                return Json(["text": Json(pairs.text(us, by, request))]);
            case "open":
                return entry(pairs.open(us, by, textOr(call.body, "text")));
            case "drop":
                return Json(["dropped": Json(call.company.peerChats.drop(textOr(call.body, "name"), textOr(call.body, "server"), textOr(call.body, "company"), call.staff))]);
            default:
                return entry(pairs.end(us, by, request));
            }
        }, 16_384, null, true),
        reading(ctRegex!`^/api/forge/accounts$`, (ref Call call) {
            managersOnly(call, "administer forge accounts");
            const forge = call.company.forgeAccounts;
            // Accounts are connected with a person's token only; the GitHub App is not offered here.
            return Json(["accounts": call.company.forgeAccounts.view()["accounts"], "can_connect": Json(false),
                "can_use_token": Json(forge.keepsTokens && call.managing !is null && call.managing()), "callback_url": Json(null)]);
        }),
        Route("POST", cast(Regex!char) ctRegex!`^/api/forge/token/(connect|refresh|disconnect|access)$`, (ref Call call) {
            import headcount.company.forgeaccounts : ForgeAccess, TOKEN_WANTED, TokenGiven;

            auto forge = call.company.forgeAccounts;
            if (!forge.keepsTokens) fail("GitHub token sign-in is unavailable.");
            const action = call.captures[0], b = call.body;
            bool authorized() => call.managing !is null && call.managing();
            // A request names exactly what its action takes, and an account by its number and the generation it was seen at.
            bool only(const string[] allowed...) => b.type == Json.Type.object && b.byKeyValue.map!(kv => kv.key).filter!(k => !allowed.canFind(k)).empty;
            bool whole(string key) => b[key].type == Json.Type.int_ && b[key].get!long > 0 && isSafeInteger(b[key].get!long);
            if (action == "access")
            {
                const access = b.type == Json.Type.object && b["access"].type == Json.Type.string ? b["access"].get!string : null;
                if (b.type != Json.Type.object || b["account_id"].type != Json.Type.int_ || b["expected_generation"].type != Json.Type.int_ || (access != "read_only" && access != "read_write"))
                    fail("Choose a current forge account and read_only or read_write access.");
                return forge.setAccess(call.staff, b["account_id"].get!long, b["expected_generation"].get!long, cast(ForgeAccess) access);
            }
            if (action == "connect")
            {
                const named = only("token", "label", "account_id", "expected_generation") && b["token"].type == Json.Type.string
                    && (b["label"].type == Json.Type.undefined || b["label"].type == Json.Type.string)
                    && (b["account_id"].type == Json.Type.undefined) == (b["expected_generation"].type == Json.Type.undefined)
                    && (b["account_id"].type == Json.Type.undefined || (whole("account_id") && whole("expected_generation")));
                if (!named) fail(TOKEN_WANTED);
                auto given = TokenGiven(b["token"].get!string, b["label"].type == Json.Type.string ? b["label"].get!string : null);
                if (b["account_id"].type != Json.Type.undefined)
                {
                    given.account = b["account_id"].get!long;
                    given.expectedGeneration = b["expected_generation"].get!long;
                }
                return forge.connectWith(call.staff, given, &authorized);
            }
            if (!only("account_id", "expected_generation") || !whole("account_id") || !whole("expected_generation")) fail("Choose a current GitHub token account.");
            const id = b["account_id"].get!long, generation = b["expected_generation"].get!long;
            return action == "refresh" ? forge.refreshToken(call.staff, id, generation, &authorized) : forge.disconnectToken(call.staff, id, generation);
        }, 4096, null, true),
        reading(ctRegex!`^/api/project/([a-z0-9-]+)/forge$`, (ref Call call) {
            managersOnly(call, "administer project forge repositories");
            auto forge = call.company.forgeAccounts, all = forge.view();
            const project = "P:" ~ call.captures[0];
            return Json(["accounts": all["accounts"], "repositories": forge.links(call.captures[0]),
                "ci_gate": Json(["enabled": Json(all["ci_gate"]["projects"][].canFind!(p => p == project)), "active": all["ci_gate"]["active"]])]);
        }),
        reading(ctRegex!`^/api/pr-policy$`, (ref Call call) {
            managersOnly(call, "read PR policy settings");
            auto policy = Json(["company": Json(call.company.forgeAccounts.behindLimit()), "override": Json(null)]);
            if (auto project = "project" in call.query)
            {
                auto row = call.company.db.get("SELECT rebase_behind_limit FROM projects WHERE slug=?", *project);
                if (row.type == Json.Type.undefined) fail("No such project.");
                policy["override"] = row["rebase_behind_limit"];
            }
            return policy;
        }),
        filing(ctRegex!`^/api/tickets/(\d+)/reviews/(\d+)/report$`, (ref Call call) {
            const review = call.company.reviews.get(TicketId(call.captures[0].to!long), Nullable!long(call.captures[1].to!long));
            if (review.result.isNull) fail("This review report is still pending.");
            return FileReply("text/plain; charset=utf-8",
                cast(immutable(ubyte)[])((review.superseded ? "Historical/superseded round.\n\n" : "") ~ review.outcome ~ "\n\n" ~ review.result.get.report).idup);
        }),
        filing(ctRegex!`^/api/command-result/R?-?(\d+)/(log|screenshot)$`, (ref Call call) {
            const id = call.captures[0].to!long;
            if (call.captures[1] == "log") return FileReply("text/plain; charset=utf-8", cast(immutable(ubyte)[]) call.company.evidence.output(id).idup);
            string mime;
            auto image = call.company.evidence.screenshot(id, mime);
            return FileReply(mime, image);
        }),
        // The image behind an attachment. Only files the company recorded are served; the number is the only input.
        filing(ctRegex!`^/api/attachment/A?-?(\d+)$`, (ref Call call) {
            import std.file : read;

            const a = call.company.conversations.attachment(AttachmentId(call.captures[0].to!long));
            return FileReply(a.mime, cast(immutable(ubyte)[]) read(a.file));
        }),
        reading(ctRegex!`^/api/staff/([\w-]+)$`, (ref Call call) => personPage(call.company, call.staff, call.captures[0])),
        reading(ctRegex!`^/api/(project|staff|session)/(S?-?\d+|[\w-]+)/workdirs$`, (ref Call call) {
            return folderList(call.company.workdirs.list(call.staff, folderScope(call.captures[0]), folderOwner(call.captures)));
        }),
        writing(ctRegex!`^/api/(project|staff|session)/(S?-?\d+|[\w-]+)/workdirs$`, (ref Call call) {
            const sent = call.body.type == Json.Type.object;
            return folderList(call.company.workdirs.save(call.staff, folderScope(call.captures[0]), folderOwner(call.captures),
                sent ? call.body["folders"] : Json.undefined, sent ? call.body["version"] : Json.undefined));
        }),
        reading(ctRegex!`^/api/staff/([\w-]+)/progress$`, (ref Call call) {
            const person = call.company.org.staff(call.captures[0]);
            return person.kind == StaffKind.agent ? toWire(call.company.activity.progress(person.id)) : Json.emptyArray;
        }),
        reading(ctRegex!`^/api/staff/([\w-]+)/activity$`, (ref Call call) {
            const before = "before" in call.query;
            auto found = call.company.activity.page(call.captures[0], before is null ? Nullable!string.init : Nullable!string(*before));
            auto page = toWire(found);
            page["current"] = found.current.isNull ? Json(null) : toWire(summaryOf(call.company, found.current.get));
            return page;
        }),
        reading(ctRegex!`^/api/usage-history$`, (ref Call call) {
            import headcount.agent.history : archivedUsage;

            return toWire(archivedUsage(call.company.db));
        }),
        reading(ctRegex!`^/api/accounts/([^/]+)/history$`, (ref Call call) {
            import std.datetime.systime : Clock;
            import std.datetime.timezone : UTC;
            import std.uri : decodeComponent;

            import headcount.agent.history : usageHistory;

            return toWire(usageHistory(call.company.db, call.company.accounts.get(decodeComponent(call.captures[0])), Clock.currTime(UTC())));
        }),
        reading(ctRegex!`^/api/burn$`, (ref Call call) =>
            toWire(call.company.burn.of(call.query.get("scope", "company"), call.query.get("id", null), call.query.get("window", "7d")))),
        reading(ctRegex!`^/api/model-options$`, (ref Call call) {
            import std.datetime.systime : Clock;
            import std.datetime.timezone : UTC;

            return toWire(call.company.accounts.modelOptions(Clock.currTime(UTC())));
        }),
        reading(ctRegex!`^/api/graveyard$`, (ref Call call) => toWire(call.company.presence.graveyard())),
        reading(ctRegex!`^/api/stoppages$`, (ref Call call) => toWire(call.company.presence.stoppages())),
        reading(ctRegex!`^/api/projects$`, (ref Call call) {
            static struct Summary
            {
                string slug, name;
                Nullable!string lead;
                ProjectStatus status;
                Health health;
                string now;
            }

            auto org = call.company.org;
            return toWire(call.company.db.list!Project("SELECT * FROM projects ORDER BY slug")
                .map!(p => Summary(p.slug, p.name, p.lead_id.isNull ? Nullable!string.init : Nullable!string(org.staff(p.lead_id.get).handle), p.status, p.health, p.now)).array);
        }),
        // What to show for references met in text: a ticket's short name, and whether a person is an agent with a session to open.
        reading(ctRegex!`^/api/ref-labels$`, (ref Call call) {
            import std.array : join, split;
            import std.string : strip;

            auto db = call.company.db;
            auto labels = Json.emptyObject;
            string[] tickets, people;
            foreach (reference; call.query.get("refs", "").split(",").map!(r => r.strip).filter!(r => r.length).array[0 .. min($, 256)])
            {
                if (!reference.matchFirst(ctRegex!`^T-[1-9]\d{0,14}$`).empty) tickets ~= reference[2 .. $];
                else if (!reference.matchFirst(ctRegex!`^@[a-z0-9][a-z0-9_-]*$`).empty && !people.canFind(reference[1 .. $])) people ~= reference[1 .. $];
            }
            if (tickets.length)
                foreach (t; db.all("SELECT id, title, label FROM tickets WHERE id IN (" ~ tickets.join(",") ~ ")"))
                    labels["T-" ~ t["id"].get!long.to!string] = Json(["title": t["title"],
                        "short": Json(shortLabel(t["title"].get!string, t["label"].type == Json.Type.string ? Nullable!string(t["label"].get!string) : Nullable!string.init))]);
            foreach (handle; people)
            {
                auto p = db.get("SELECT kind, (SELECT MAX(id) FROM sessions WHERE staff_id=staff.id) last FROM staff WHERE handle=?", handle);
                if (p.type != Json.Type.object) continue;
                const agent = p["kind"].get!string == "agent" && p["last"].type == Json.Type.int_;
                labels["@" ~ handle] = Json(["kind": p["kind"], "session": agent ? Json("S-" ~ p["last"].get!long.to!string) : Json(null)]);
            }
            return labels;
        }),
        reading(ctRegex!`^/api/accounts$`, (ref Call call) {
            import headcount.agent.antigravity : PLANS, PLAN_CHECKED, PLAN_SOURCE;

            auto company = call.company;
            auto view = Json.emptyObject;
            const fallback = company.accounts.fallback();
            view["default"] = fallback.isNull ? Json(null) : Json(fallback.get.name);
            view["accounts"] = Json(company.accounts.all.map!((a) {
                auto row = toWire(company.accounts.view(a));
                row["checked_at"] = toWire(a.usage_at);
                return row;
            }).array);
            view["agy_plans"] = Json.emptyObject;
            view["agy_plans"]["plans"] = toWire(PLANS);
            view["agy_plans"]["source"] = PLAN_SOURCE;
            view["agy_plans"]["checked"] = PLAN_CHECKED;
            return view;
        }),
        reading(ctRegex!`^/api/inbox$`, (ref Call call) {
            const collaborations = call.query.get("collaborations_only", "") == "1";
            InboxOptions options = {include_read: !collaborations, collaborations_only: collaborations, limit: 60};
            return toWire(call.company.events.inbox(call.staff, options));
        }),
        // Answers once the readings are in, so that the page that asked shows them.
        writing(ctRegex!`^/api/accounts/refresh$`, (ref Call call) {
            import core.time : msecs, MonoTime, seconds;
            import vibe.core.core : sleep;

            auto host = call.company.host.running, accounts = call.company.accounts;
            if (host is null) return Json(["ok": Json(true)]);
            const name = call.body.type == Json.Type.object && call.body["name"].type == Json.Type.string ? call.body["name"].get!string : null;
            const began = now();
            host.refreshUsage(name);
            const until = MonoTime.currTime + 60.seconds;
            // A sign-in several companies share may be read by another of them: it is the account that says when a reading is in.
            bool waiting() => name.length ? accounts.get(name).usage_at.get("") < began
                : accounts.all.any!(a => a.disabled_at.isNull && a.usage_at.get("") < began);
            while (waiting && MonoTime.currTime < until) sleep(100.msecs);
            // Asked of them all, each account shows for itself what came of it.
            if (!name.length) return Json(["ok": Json(true)]);
            if (auto why = unread(accounts.get(name), began)) throw new HeadcountError(why);
            return Json(["ok": Json(true)]);
        }),
        writing(ctRegex!`^/api/inbox/read$`, (ref Call call) {
            if (call.body.type == Json.Type.object && call.body["collaborations_only"].type == Json.Type.bool_ && call.body["collaborations_only"].get!bool)
            {
                if (call.body["from_id"].type != Json.Type.int_ || call.body["through_id"].type != Json.Type.int_) fail("Name the notices read: from_id and through_id.");
                call.company.events.markCollaborationRead(call.staff, NoticeId(call.body["from_id"].get!long), NoticeId(call.body["through_id"].get!long));
            }
            else call.company.events.markRead(call.staff);
            return done();
        }),
        // Everything else a person does goes through the tool table, as it does for an agent.
        writing(ctRegex!`^/api/tool/(\w+)$`, (ref Call call) {
            auto caller = Caller(call.company, call.staff);
            auto reply = done();
            // A person's client gets an image as the line that says what it is; it shows images from their own routes.
            // A call the host must do part of is waited for here, as an agent's is.
            const output = allTools().callWaiting(caller, call.captures[0], call.body, call.pause, call.check);
            reply["result"] = output.picture.isNull ? output.value : Json(output.text);
            return reply;
        }),
    ];
}

// Why an account asked for a new reading at a time has none; null when it has.
private string unread(const Account a, string since)
{
    const last = a.usage.isNull ? "" : a.usage.get.checked_at;
    const shown = last.length ? " What is shown was read at " ~ last ~ "." : "";
    if (a.usage_at.get("") < since) return "No new usage reading of " ~ a.name ~ " came within a minute." ~ shown;
    if (a.usage.isNull) return "The usage of " ~ a.name ~ " could not be read.";
    const u = a.usage.get;
    if (!u.failed_probe.isNull && u.failed_probe.get.at >= since) return "The usage of " ~ a.name ~ " could not be read: " ~ u.failed_probe.get.error ~ "." ~ shown;
    if (!u.ok) return "The usage of " ~ a.name ~ " could not be read: " ~ u.error.get("no reason given") ~ ".";
    return null;
}

unittest
{
    import headcount.agent : FailedProbe, UsageReading;

    enum BEFORE = "2026-12-23T10:00:00.000Z", ASKED = "2026-12-23T12:00:00.000Z", AFTER = "2026-12-23T12:00:05.000Z";
    Account account(UsageReading r, string at)
    {
        Account a;
        a.name = "codex";
        a.usage_json = r.toJson;
        a.usage_at = at;
        return a;
    }

    UsageReading r;
    r.ok = true;
    r.checked_at = AFTER;
    assert(unread(account(r, AFTER), ASKED) is null);
    r.checked_at = BEFORE;
    assert(unread(account(r, BEFORE), ASKED) == "No new usage reading of codex came within a minute. What is shown was read at " ~ BEFORE ~ ".");
    r.failed_probe = FailedProbe(AFTER, "timed out");
    assert(unread(account(r, AFTER), ASKED) == "The usage of codex could not be read: timed out. What is shown was read at " ~ BEFORE ~ ".");
    r = UsageReading.init;
    r.error = "Not signed in";
    assert(unread(account(r, AFTER), ASKED) == "The usage of codex could not be read: Not signed in.");
}

// A save over what was changed since it was read, as a client sends it.
unittest
{
    import std.digest.sha : sha256Of;
    import std.file : mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import std.uuid : randomUUID;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.web.files : WebFiles;
    import headcount.web.server : Mount, testRequest, Web;
    import headcount.web.signin : Grant, Registration, SignIn;

    const dir = buildPath(tempDir, "headcount-late-save-" ~ randomUUID().toString);
    mkdirRecurse(buildPath(dir, "app"));
    scope (exit) rmdirRecurse(dir);
    write(buildPath(dir, "app", "index.html"), "<p>app");
    auto company = testCompany();
    scope (exit) company.db.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    auto store = new SignIn(buildPath(dir, "auth.db"));
    scope (exit) store.close();
    store.hasher = (string password, const ubyte[] salt) => sha256Of(cast(const(ubyte)[]) password ~ salt).dup;
    store.createUser(Registration("manu", Nullable!string.init, "Manu", "correct horse battery"), Nullable!(Grant[])([Grant(0, "main", manu.value)]));
    auto web = new Web(store, [Mount("main", "Main", company)], new WebFiles(dir));
    web.routes = companyRoutes();
    const signedIn = web.serve(testRequest("POST", "/api/auth/login", null, `{"login":"manu","password":"correct horse battery"}`));
    const cookie = signedIn.headers["Set-Cookie"].matchFirst(ctRegex!`=([^;]+)`)[1].idup;
    Json use(string tool, string arguments, int status)
    {
        const got = web.serve(testRequest("POST", "/api/tool/" ~ tool, cookie, arguments));
        assert(got.status == status, got.text);
        return parseJsonString(got.text);
    }

    use("kb_write", `{"slug":"guide","title":"Guide","body":"One.","expected_version":0}`, 200);
    use("kb_write", `{"slug":"guide","body":"Two.","expected_version":1}`, 200);
    auto late = use("kb_write", `{"slug":"guide","body":"Mine.","expected_version":1}`, 409);
    assert(late["code"] == "VERSION_CHANGED" && late["error"] == "This article is at version 2 now, not 1." && company.kb.show("guide").body == "Two.");
    use("context_set", `{"key":"note","value":"One","expected_updated_at":""}`, 200);
    late = use("context_set", `{"key":"note","value":"Mine","expected_updated_at":""}`, 409);
    assert(late["code"] == "VERSION_CHANGED" && company.memories.get(company.org.staff(manu), "me", "note").value == "One");

    string read()
    {
        const got = web.serve(testRequest("GET", "/api/positions", cookie));
        return parseJsonString(got.text)[].filter!(r => r["slug"] == "coder").front["model_choices_version"].get!string;
    }
    use("position_define", `{"slug":"coder","title":"Coder","expected_model_choices_version":""}`, 200);
    const version_ = read();
    use("position_define", `{"slug":"coder","worker_models":["opus-5"],"expected_model_choices_version":"` ~ version_ ~ `"}`, 200);
    foreach (stale; [version_, ""])
    {
        late = use("position_define", `{"slug":"coder","title":"Mine","worker_models":[],"expected_model_choices_version":"` ~ stale ~ `"}`, 409);
        assert(late["code"] == "VERSION_CHANGED" && company.org.position("coder").title == "Coder" && company.org.position("coder").workerModels == ["opus-5"]);
    }
    assert(read() != version_);
}

unittest
{
    import std.exception : collectExceptionMsg;

    import headcount.company : testCompany;
    import headcount.company.coderefs : CodeTarget;
    import headcount.company.conversations : OpenConversation;
    import headcount.company.org : Hire;
    import headcount.company.roles : DefineRole;
    import headcount.company.tickets : CreateTicket, TicketPatch;

    alias S = Nullable!string;
    auto company = testCompany();
    scope (exit) company.db.close();
    company.runtimes.hostModels = null;
    company.accounts.hostAccount = null;
    company.accounts.registerMachineSignIns();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    company.roles.define(DefineRole(slug: "lead", title: S("Lead"), can_manage: Nullable!bool(true)));
    company.roles.define(DefineRole(slug: "coder", title: S("Coder"), kind: Nullable!PositionKind(PositionKind.worker), reports_to: S("lead"), account: S("claude"), model: S("opus-5")));
    company.org.seat(ada, "coder");
    auto routes = companyRoutes();
    Json ask(string method, string path, StaffId staff, Json body = Json.undefined, string[string] query = null)
    {
        foreach (route; routes)
        {
            if (route.method != method) continue;
            auto m = path.matchFirst(route.pattern);
            if (m.empty) continue;
            auto call = Call(company, staff);
            call.captures = m.array[1 .. $].map!(c => c.idup).array;
            call.body = body;
            call.query = query;
            return route.run(call);
        }
        assert(0, "no route for " ~ path);
    }

    // Roles, as the Roles page reads them.
    auto roles = ask("GET", "/api/positions", manu);
    auto coder = roles[].filter!(r => r["slug"] == "coder").front;
    assert(coder["kind"] == "worker" && coder["reports_to"] == "lead" && coder["account"] == "claude" && coder["model"] == "opus-5" && coder["occupants"][0] == "ada"
        && coder["past"] == 1 && coder["exhaustion_migration"] == "off" && coder["codex_sandbox"].type == Json.Type.null_ && coder["project"].type == Json.Type.null_);
    assert(coder["role_model_choices"]["pairs"][0]["model"] == "opus-5" && coder["worker_model_pairs"].length == 0 && coder["resolved"]["model"] == "opus-5"
        && coder["by_account"]["claude"]["account"] == "claude" && coder["workdirs"]["version"] == "" && coder["workdirs"]["shared"].length == 0);

    // Settings only a manager reads.
    assert(collectExceptionMsg(ask("GET", "/api/review-criteria", ada)) == "Only a manager can read review criteria settings");
    assert(ask("GET", "/api/review-criteria", manu)["roles"].length >= 2 && ask("GET", "/api/company-guidance", manu)["exists"] == false);

    // The frame: the caller, the team with what each is doing, the role tree and the counts.
    auto state = ask("GET", "/api/state", manu);
    assert(state["me"] == "manu" && state["host"] == false && state["running_turns"] == 0 && state["retired"] == 0 && state["stopped"] == 0 && state["host_paused"].type == Json.Type.null_);
    auto people = state["staff"][].array;
    assert(people.length == 2 && people[1]["handle"] == "ada" && people[1]["state"] == "sleeping" && people[1]["positions"][0]["slug"] == "coder"
        && people[1]["model"]["name"] == "opus-5" && people[1]["model"]["pending"].type == Json.Type.null_ && people[1]["pr_links"].length == 0 && people[0]["state"] == "human" && people[0]["model"].type == Json.Type.null_);
    assert(state["org"][].filter!(r => r["slug"] == "coder").front["reports_to"] == "lead" && state["accounts"][0]["windows"].type == Json.Type.array
        && state["decisions"].length == 0 && state["unread"] == 0);
    // Those who have retired are among the staff unless they are left out, and can be asked for alone.
    company.db.run("UPDATE staff SET status='retired' WHERE handle='ada'");
    string[] handles(Json rows) => rows[].map!(p => p["handle"].get!string).array;
    assert(handles(ask("GET", "/api/state", manu)["staff"]) == ["manu", "ada"] && handles(ask("GET", "/api/retired", manu)) == ["ada"]);
    auto present = ask("GET", "/api/state", manu, Json.undefined, ["retired": "0"]);
    assert(handles(present["staff"]) == ["manu"] && present["retired"] == 1 && present["staff"][0] == ask("GET", "/api/state", manu)["staff"][0]);
    // One deleted since keeps the status, but is on no list and so not counted.
    company.db.run("UPDATE staff SET deleted_at='2026-12-01T00:00:00.000Z' WHERE handle='ada'");
    assert(ask("GET", "/api/state", manu)["retired"] == 0 && ask("GET", "/api/retired", manu).length == 0);
    company.db.run("UPDATE staff SET status='active', deleted_at=NULL WHERE handle='ada'");

    // Tickets, memories, conversations, accounts and the inbox.
    company.tickets.create(CreateTicket(by: manu, title: "Port the edge", assignee: "ada"));
    auto tickets = ask("GET", "/api/tickets", manu);
    assert(tickets.length == 1 && tickets[0]["ref"] == "T-1" && tickets[0]["assignee"] == "@ada" && tickets[0]["short"] == "Port the edge" && tickets[0]["total"] == 0);
    company.memories.set(company.org.staff(manu), "me", "note", "body text");
    assert(ask("GET", "/api/memory", manu)["entries"][0]["key"] == "note" && ask("GET", "/api/memory", manu, Json.undefined, ["key": "note"])["value"] == "body text");
    assert(ask("GET", "/api/conversations", manu, Json.undefined, ["mine": "1"]).type == Json.Type.array);
    assert(ask("GET", "/api/accounts", manu)["accounts"][0]["name"].type == Json.Type.string && ask("GET", "/api/accounts", manu)["agy_plans"]["plans"].length > 2);
    assert(ask("GET", "/api/inbox", ada).type == Json.Type.array && ask("POST", "/api/inbox/read", ada)["ok"] == true);
    assert(ask("POST", "/api/accounts/refresh", manu, Json(["name": Json("main")]))["ok"] == true);
    // A route that answers with a file.
    FileReply fetch(string path, StaffId staff)
    {
        foreach (route; routes)
        {
            auto m = path.matchFirst(route.pattern);
            if (route.file is null || m.empty) continue;
            auto call = Call(company, staff);
            call.captures = m.array[1 .. $].map!(c => c.idup).array;
            return route.file(call);
        }
        assert(0, "no file route for " ~ path);
    }

    assert(collectExceptionMsg(fetch("/api/attachment/A-9", manu)) == "No such attachment: A-9" && collectExceptionMsg(fetch("/api/command-result/R-9/log", manu)) == "No such command result: R-9");
    assert(collectExceptionMsg(fetch("/api/tickets/1/reviews/1/report", manu)).length);
    assert(ask("GET", "/api/pr-policy", manu)["override"].type == Json.Type.null_ && collectExceptionMsg(ask("GET", "/api/pr-policy", manu, Json.undefined, ["project": "nowhere"])) == "No such project.");
    assert(collectExceptionMsg(ask("GET", "/api/pr-policy", ada)) == "Only a manager can read PR policy settings");

    // Forge accounts, as Company Settings and a project's page read them; no token is taken where none can be kept.
    auto forgeView = ask("GET", "/api/forge/accounts", manu);
    assert(forgeView["accounts"].length == 0 && forgeView["can_use_token"] == false && forgeView["can_connect"] == false && forgeView["callback_url"].type == Json.Type.null_);
    assert(collectExceptionMsg(ask("GET", "/api/forge/accounts", ada)) == "Only a manager can administer forge accounts");
    assert(collectExceptionMsg(ask("POST", "/api/forge/token/connect", manu, Json(["token": Json("ghp_x")]))) == "GitHub token sign-in is unavailable.");
    assert(collectExceptionMsg(ask("GET", "/api/project/nowhere/forge", manu)) == "No such project.");
    assert(collectExceptionMsg(ask("GET", "/api/project/nowhere/forge", ada)) == "Only a manager can administer project forge repositories");
    assert(ask("GET", "/api/session-import/accounts", manu).type == Json.Type.array && collectExceptionMsg(ask("GET", "/api/session-import/list", ada)) == "Only a human manager can import external sessions.");
    assert(collectExceptionMsg(ask("POST", "/api/session-import", manu, Json(["confirmed": Json(true), "position": Json("coder")]))) == "Choose a session, confirm its working folder and enter a worker name.");
    // Ticket pages: filtered, in due order, each continued by the cursor of the one before.
    company.tickets.create(CreateTicket(by: manu, title: "Second", tags: ["edge"]));
    company.tickets.create(CreateTicket(by: manu, title: "Third", tags: ["edge"]));
    Json pageOf(string[][string] all)
    {
        string[string] first;
        foreach (key, values; all) first[key] = values[0];
        foreach (route; routes)
            if (route.method == "GET" && !"/api/tickets".matchFirst(route.pattern).empty)
            {
                auto call = Call(company, manu);
                call.query = first;
                call.queryAll = all;
                return route.run(call);
            }
        assert(0);
    }

    auto page = pageOf(["filters": ["1"], "limit": ["2"]]);
    assert(page["total"] == 3 && page["tickets"].length == 2 && page["tickets"][0]["ref"] == "T-1" && page["next_cursor"].type == Json.Type.string
        && page["consistency"] == "live" && page["scope"]["project"].type == Json.Type.null_ && page["states"].length == 0);
    auto rest = pageOf(["filters": ["1"], "limit": ["2"], "cursor": [page["next_cursor"].get!string]]);
    assert(rest["tickets"].length == 1 && rest["tickets"][0]["ref"] == "T-3" && rest["next_cursor"].type == Json.Type.null_);
    auto tagged = pageOf(["filters": ["1"], "tag": ["edge"], "state": ["open", "backlog", "open"]]);
    assert(tagged["total"] == 2 && tagged["tags"][0] == "edge" && tagged["states"].length == 2 && tagged["states"][0] == "backlog");
    assert(collectExceptionMsg(pageOf(["filters": ["1"], "limit": ["3"], "cursor": [page["next_cursor"].get!string]])) == "Invalid or obsolete Tickets cursor; refresh results.");
    // One of a length no cursor has is refused like any other that was not issued here, and the next request is answered as ever.
    const issued = page["next_cursor"].get!string;
    foreach (bad; ["x", "abcde", issued[0 .. (issued.length - 1) / 4 * 4 + 1], issued[0 .. $ - 4], "!!"])
        assert(collectExceptionMsg(pageOf(["filters": ["1"], "limit": ["2"], "cursor": [bad]])) == "Invalid or obsolete Tickets cursor; refresh results.", bad);
    assert(pageOf(["filters": ["1"], "limit": ["2"], "cursor": [issued]])["tickets"][0]["ref"] == "T-3");
    assert(collectExceptionMsg(pageOf(["filters": ["1"], "state": ["nope"]])) == "Unsupported ticket state.");
    assert(collectExceptionMsg(pageOf(["filters": ["1"], "limit": ["0"]])) == "Ticket page limit must be an integer from 1 to 200.");

    // What is stuck, the projects, and the labels of references.
    const held = company.tickets.create(CreateTicket(by: manu, title: "Held"));
    company.tickets.update(held, manu, TicketPatch(status: Nullable!TicketStatus(TicketStatus.blocked)));
    auto stuck = ask("GET", "/api/stoppages", manu);
    assert(stuck["blocked"][0]["ticket"] == "T-" ~ held.to!string && stuck["blocked"][0]["reason"].type == Json.Type.null_ && stuck["silent"].length == 0
        && stuck["categories"].length == 5 && stuck["counts"][4]["category"] == "other" && stuck["nudges"]["total"] == 0);
    assert(ask("GET", "/api/projects", manu).type == Json.Type.array);
    auto labels = ask("GET", "/api/ref-labels", manu, Json.undefined, ["refs": "T-1,@ada,@nobody,junk"]);
    assert(labels["T-1"]["title"].type == Json.Type.string && labels["@ada"]["kind"] == "agent" && labels["@nobody"].type == Json.Type.undefined);

    // A session.
    import headcount.db : now;

    const bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent)).id;
    company.db.run("INSERT INTO sessions (staff_id,status,ticket_id,home_dir,switch_json,created_at,updated_at) VALUES (?,'idle',1,'/homes/ada','{\"from_session\":7,\"pending\":{\"model\":\"opus-5\"}}',?,?)", ada, now(), now());
    const run = company.db.get("SELECT MAX(id) id FROM sessions")["id"].get!long.to!string;
    company.db.run("INSERT INTO ledger (session_id, staff_id, at, runtime, model, tokens_in, tokens_out, cache_read, cache_write) VALUES (?,?,?,'claude','opus-5',10,5,90,0)", run.to!long, ada, now());
    auto ran = ask("GET", "/api/session/S-" ~ run, manu);
    // The record, newest last, and nothing again for a reader who has it already.
    {
        import std.file : exists, rmdirRecurse, tempDir;
        import std.path : buildPath;
        import headcount.company.context : CompanyContext;

        const root = buildPath(tempDir, "headcount-record-route-test");
        if (exists(root)) rmdirRecurse(root);
        scope (exit) rmdirRecurse(root);
        company.db.context = new CompanyContext(root);
        scope (exit) company.db.context = null;
        company.records.addEntries(run.to!long, "gemini", "g-1", [Turnlet.said("user", "Begin").json, Turnlet.call("q", "read", "{}").json, Turnlet.said("assistant", "Done").json]);
        auto record = ask("GET", "/api/session/S-" ~ run ~ "/record", manu, Json.undefined, ["tail": "2"]);
        assert(record["total"] == 3 && record["entries"].length == 2 && record["entries"][0]["n"] == 2 && record["entries"][0]["kind"] == "call" && record["entries"][0]["name"] == "read");
        assert(record["entries"][1]["text"] == "Done" && record["entries"][1]["name"].type == Json.Type.null_ && record["live"].type == Json.Type.null_);
        assert(ask("GET", "/api/session/" ~ run ~ "/record", manu, Json.undefined, ["since": record["version"].get!string])["unchanged"] == true);

        company.records.mark(run.to!long, `{"type":"model_moved","nid":"g-1","from":"a","to":"b","text":"Moved."}`);
        record = ask("GET", "/api/session/S-" ~ run ~ "/record", manu, Json.undefined, ["tail": "1"]);
        assert(record["total"] == 4 && record["entries"][0] == Json(["n": Json(4), "kind": Json("model_moved"), "role": Json("host"), "name": Json("model_moved"), "text": Json("Moved."),
            "from": Json("a"), "to": Json("b")]));

        // Stopped by its provider's safeguards, it is among what waits for the person its agent answers to, until they let it go on.
        {
            import headcount.agent : SafetyStop;

            const was = company.db.get("SELECT status, prompt, prompt_wake, switch_json FROM sessions WHERE id=?", run.to!long);
            company.db.run("UPDATE sessions SET status='idle' WHERE id=?", run.to!long);
            company.control.stoppedByProvider(SessionId(run.to!long), SafetyStop("cyber", "Flagged.", null, true));
            auto waiting = ask("GET", "/api/state", manu)["provider_stops"];
            assert(waiting.length == 1 && waiting[0]["session"] == "S-" ~ run && waiting[0]["staff"] == "ada" && waiting[0]["message"] == "Flagged." && waiting[0]["link"].type == Json.Type.null_);
            assert(ask("GET", "/api/session/" ~ run, manu)["provider_stop"]["provider"] == "Anthropic");
            assert(ask("POST", "/api/session/S-" ~ run ~ "/continue", manu)["told"] == "S-" ~ run ~ " goes on with its next turn." && !ask("GET", "/api/state", manu)["provider_stops"].length);
            company.db.run("UPDATE sessions SET status=?, prompt=?, prompt_wake=?, switch_json=? WHERE id=?", was["status"], was["prompt"], was["prompt_wake"], was["switch_json"], run.to!long);
        }

        // Its notices: one its backend received, placed at the entry that carried it, and one still waiting.
        import std.algorithm : all;
        import headcount.company.events : Emit;

        const session = SessionId(run.to!long), worker = company.sessions.get(session).staff_id;
        NoticeId tell(string summary)
        {
            company.events.emit(Emit(type: "ticket.updated", entity: company.refer(Entity.ticket, 1), actor: manu, summary: summary, notify: [worker]));
            return NoticeId(company.db.get("SELECT max(id) id FROM notices WHERE staff_id=?", worker)["id"].get!long);
        }

        const before = company.db.get("SELECT COALESCE(max(id),0) id FROM notices WHERE staff_id=?", worker)["id"].get!long;
        company.db.run("UPDATE notices SET delivered_at=?, read_at=? WHERE staff_id=?", now(), now(), worker);
        const took = tell("Begin."), waits = tell("Later.");
        company.events.receive([took], session, `{"runtime":"gemini","seq":0,"d":"one"}`);
        auto listed = ask("GET", "/api/session/S-" ~ run ~ "/notices", manu);
        auto shown = listed["notices"].get!(Json[]).filter!(n => n["id"].get!long > before).array;
        assert(listed["session"] == session.value && listed["more"] == false && shown.length == 2);
        assert(shown[0]["id"] == took.value && shown[0]["state"] == "received" && shown[0]["entry"] == 1 && shown[0]["live_key"].type == Json.Type.null_
            && shown[0]["kind"] == "notice" && shown[0]["from"] == "@manu" && shown[0]["text"].get!string.canFind("Begin.") && shown[0]["received_at"].type == Json.Type.string);
        assert(shown[1]["id"] == waits.value && shown[1]["state"] == "waiting" && shown[1]["entry"].type == Json.Type.null_ && shown[1]["received_at"].type == Json.Type.null_);
        assert(ask("GET", "/api/session/" ~ run ~ "/notices", manu, Json.undefined, ["since": listed["version"].get!string])["unchanged"] == true);
        assert(ask("GET", "/api/session/" ~ run ~ "/notices", manu, Json.undefined, ["state": "received"])["notices"].get!(Json[]).all!(n => n["state"] == "received"));
        assert(collectExceptionMsg(ask("GET", "/api/session/" ~ run ~ "/notices", manu, Json.undefined, ["state": "lost"])) == "state must be waiting or received.");
        // Receipt changes the version.
        company.events.receive([waits], session, null);
        assert(ask("GET", "/api/session/" ~ run ~ "/notices", manu)["version"] != listed["version"]);
        company.db.run("UPDATE notices SET delivered_at=?, read_at=? WHERE staff_id=?", now(), now(), worker);
    }
    assert(ran["id"] == "S-" ~ run && ran["status"] == "idle" && ran["resumable"] == "not_started" && ran["ticket"] == "T-1" && ran["home"] == "/homes/ada"
        && ran["progress"].type == Json.Type.null_ && ran["selection"].type == Json.Type.null_ && ran["imported"] == false && ran["record_bytes"] == 0);
    assert(ran["cache"]["share"] == 0.9 && ran["cache"]["input_total"] == 100 && ran["cache"]["scope"] == "turn aggregate" && ran["cache"]["unreported"].length == 0);
    assert(ran["switching"]["from"] == "S-7" && ran["switching"]["to"].type == Json.Type.null_ && ran["switching"]["pending"]["model"] == "opus-5"
        && ran["switching"]["pending"]["account"].type == Json.Type.null_ && ran["switching"]["handover"].type == Json.Type.null_);
    assert(ran["effort"]["levels"].type == Json.Type.array && ask("GET", "/api/session/" ~ run, bob)["home"].type == Json.Type.null_);

    // Burn.
    auto burnt = ask("GET", "/api/burn", manu, Json.undefined, ["scope": "staff", "id": "ada", "window": "all"]);
    assert(burnt["scope"]["kind"] == "staff" && burnt["scope"]["ref"] == "@ada" && burnt["totals"]["turns"] == 1 && burnt["quick"]["1h"]["turns"] == 1
        && burnt["totals"]["agy_estimate"]["partials"].type == Json.Type.object && burnt["totals"]["codex_estimate"]["scope"].type == Json.Type.undefined
        && burnt["notes"]["attribution"].type == Json.Type.undefined && burnt["breakdowns"][0]["rows"][0]["label"] == "No ticket" && burnt["breakdowns"][0]["rows"][0]["ref"].type == Json.Type.null_ && burnt["split_available"] == true);

    // The folders kept for a worker and for a session, each with the version a save must send back.
    auto folders = ask("GET", "/api/staff/ada/workdirs", manu);
    assert(folders["configured"].length == 0 && folders["available"].length == 0 && folders["version"] == 0);
    assert(ask("POST", "/api/staff/ada/workdirs", manu, Json(["folders": Json.emptyArray, "version": Json(0)]))["version"] == 0);
    assert(ask("GET", "/api/session/S-" ~ run ~ "/workdirs", manu)["version"] == 0 && ask("GET", "/api/session/" ~ run ~ "/workdirs", manu)["configured"].type == Json.Type.array);
    // Every folder a session works in, by whatever it was granted, is on its page for a manager.
    {
        import std.file : mkdirRecurse, rmdirRecurse, tempDir;
        import std.path : buildPath;
        import std.uuid : randomUUID;
        import headcount.company.context : realPath;

        const root = buildPath(realPath(tempDir), "headcount-session-folders-" ~ randomUUID().toString), home = buildPath(root, "home"), shared_ = buildPath(root, "shared"), own = buildPath(root, "own");
        foreach (folder; [home, shared_, own]) mkdirRecurse(folder);
        scope (exit) rmdirRecurse(root);
        company.db.run("UPDATE sessions SET home_dir=? WHERE id=?", home, run.to!long);
        company.workdirs.shared_ = [shared_];
        scope (exit) company.workdirs.shared_ = null;
        assert(ask("POST", "/api/staff/ada/workdirs", manu, Json(["folders": Json([Json(own)]), "version": Json(0)]))["version"] == 1);
        assert(ask("GET", "/api/session/" ~ run, manu)["folders"] == Json([Json(home), Json(shared_), Json(own)]));
        assert(ask("GET", "/api/session/" ~ run, ada)["home"] == home && ask("GET", "/api/session/" ~ run, ada)["folders"].type == Json.Type.null_);
        // None once it has ended, or while it has no home yet.
        company.db.run("UPDATE sessions SET status='done' WHERE id=?", run.to!long);
        assert(ask("GET", "/api/session/" ~ run, manu)["folders"].type == Json.Type.null_);
        company.db.run("UPDATE sessions SET status='idle', home_dir=NULL WHERE id=?", run.to!long);
        assert(ask("GET", "/api/session/" ~ run, manu)["folders"].type == Json.Type.null_ && ask("GET", "/api/session/" ~ run, manu)["home"].type == Json.Type.null_);
        ask("POST", "/api/staff/ada/workdirs", manu, Json(["folders": Json.emptyArray, "version": Json(1)]));
        company.db.run("UPDATE sessions SET home_dir='/homes/ada' WHERE id=?", run.to!long);
    }

    // A person's page.
    auto person = ask("GET", "/api/staff/ada", manu);
    assert(person["handle"] == "ada" && person["dm"].type == Json.Type.null_ && person["model"] == "" && person["account"] == "" && person["effort"].type == Json.Type.null_
        && person["active"]["session"] == "S-" ~ run && person["active"]["started"] == false && person["sessions"][0]["id"] == "S-" ~ run
        && person["sessions"][0]["cache"]["input_total"] == 100 && person["reports_to"].type == Json.Type.array && person["worktrees"].length == 0);
    assert(person["context"]["personal"].type == Json.Type.array && person["context"]["positions"].type == Json.Type.array && person["by_account"].type == Json.Type.object
        && person["resolved"].type == Json.Type.object && person["fallback"].type == Json.Type.object && person["system_prompt"].type == Json.Type.string
        && person["tickets"].type == Json.Type.array && person["asking"].type == Json.Type.array && person["expertise"].type == Json.Type.array);
    assert(person["codex_sandbox"].type == Json.Type.null_ && person["codex_sandbox_default"] == "confined" && person["codex_sandbox_effective"] == "confined" && person["codex_sandbox_editable"] == false
        && person["network_own"].type == Json.Type.null_ && person["network_default"] == true && person["network_effective"] == true && ask("GET", "/api/staff/ada", ada)["codex_sandbox_editable"] == false);
    company.org.seat(manu, "lead");
    company.db.run("UPDATE staff SET network=0, codex_sandbox='full' WHERE handle='ada'");
    person = ask("GET", "/api/staff/ada", manu);
    assert(person["codex_sandbox"] == "full" && person["codex_sandbox_default"] == "confined" && person["codex_sandbox_effective"] == "full" && person["codex_sandbox_editable"] == true && person["network_own"] == false && person["network_default"] == true
        && person["network_effective"] == false && person["network"].get!string.canFind("Web tools off (agent)"), person["network"].toString);
    company.db.run("UPDATE staff SET network=NULL, codex_sandbox=NULL WHERE handle='ada'");
    assert(ask("GET", "/api/staff/manu", manu)["codex_sandbox_editable"].type == Json.Type.undefined);
    assert(ask("GET", "/api/staff/manu", manu)["system_prompt"].type == Json.Type.null_ && ask("GET", "/api/staff/manu", manu)["active"].type == Json.Type.null_);

    // What a member has been doing.
    assert(ask("GET", "/api/staff/manu/progress", manu).length == 0 && ask("GET", "/api/staff/ada/progress", manu).type == Json.Type.array);
    auto deeds = ask("GET", "/api/staff/manu/activity", manu);
    assert(deeds["member"] == "manu" && deeds["current"].type == Json.Type.null_ && deeds["older"].type == Json.Type.null_
        && deeds["events"][0]["id"].type == Json.Type.int_ && deeds["events"][0]["refs"].type == Json.Type.array);

    // A ticket's page.
    const sub = company.tickets.create(CreateTicket(by: manu, title: "Sub", depends_on: [TicketId(1)]));
    company.codeRefs.add(TicketId(1), ada, CodeTarget(repo_url: S("https://github.com/acme/app"), branch: S("edge"), pr_url: S("https://github.com/acme/app/pull/7")));
    company.tickets.note(TicketId(1), ada, "halfway");
    auto whole = ask("GET", "/api/ticket/T-1", manu);
    assert(whole["ref"] == "T-1" && whole["brief"].type == Json.Type.string && whole["spend"]["turns"] == 0 && whole["blocked"] == false && whole["review"].type == Json.Type.null_
        && whole["sign_off"].type == Json.Type.null_ && whole["project"].type == Json.Type.null_ && whole["parent"].type == Json.Type.null_ && whole["workdirs"].type == Json.Type.array);
    assert(whole["code_refs"][0]["label"] == "[edge - #7]" && whole["code_refs"][0]["pr_label"] == "app#7" && whole["code_refs"][0]["version"] == 1
        && whole["code_refs"][0]["branch_url"] == "https://github.com/acme/app/tree/edge" && whole["can_edit_code_refs"] == true);
    assert(whole["pr_repo"].type == Json.Type.null_ && whole["forge_issue"].type == Json.Type.null_ && whole["command_results"].length == 0);
    // Beside the person on it, its pull request is shown as it was last read.
    {
        import headcount.company.forgewatch : Target;
        import headcount.forge.repository : Feedback;

        company.db.run("UPDATE sessions SET ticket_id=1 WHERE id=?", run);
        scope (exit) company.db.run("UPDATE sessions SET ticket_id=NULL WHERE id=?", run);
        Target target = {account: 1, repository: "501", name: "acme/app", number: 7, pr: "https://github.com/acme/app/pull/7"};
        Feedback read = {open: true, head: "aaa"};
        company.pullStates.read(target, read, nowMs());
        foreach (links; [ask("GET", "/api/staff/ada", manu)["pr_links"], ask("GET", "/api/state", manu)["staff"][].filter!(p => p["handle"] == "ada").front["pr_links"]])
            assert(links.length == 1 && links[0]["url"] == target.pr && links[0]["number"] == 7 && links[0]["state"] == "open" && links[0]["stale"] == false
                && links[0]["label"] == "app#7" && links[0]["age_seconds"].get!long < 60, links.toString);
        assert(ask("GET", "/api/ticket/T-1", manu)["code_refs"][0]["pr_label"] == "app#7");
    }
    assert(whole["log"]["total"].get!long >= 2 && whole["log"]["entries"][whole["log"]["entries"].length - 1]["by"] == "@ada");
    auto waits = ask("GET", "/api/ticket/" ~ sub.to!string, ada);
    assert(waits["blocked"] == true && waits["blockers"][0]["kind"] == "dependency" && waits["blockers"][0]["ref"] == "T-1" && waits["depends_on"][0]["ref"] == "T-1"
        && waits["can_edit_code_refs"] == false);

    // Tools, by name.
    auto listed = ask("POST", "/api/tool/decision_list", manu);
    assert(listed["ok"] == true && listed["result"]["asked_of_you"].length == 0 && listed["result"]["asked_by_you"].length == 0);
    assert(collectExceptionMsg(ask("POST", "/api/tool/nope", manu)) == "No such tool: nope");

    // A transcript, with what it cost and what the tickets it mentions are.
    const chat = company.conversations.start(OpenConversation(by: manu, title: "Edge", members: ["ada"], message: "see T-1 and T-99"));
    company.conversations.post(chat, ada, "T-1 is mine");
    auto talk = ask("GET", "/api/conversation/C-" ~ chat.to!string, manu);
    assert(talk["messages"].length == 2 && talk["total_messages"] == 2 && talk["spend"]["turns"] == 0 && talk["spend"]["estimate"] == true
        && talk["spend"]["api_estimate"]["scope"] == "conversation-" ~ chat.to!string && talk["ticket_refs"].length == 1 && talk["ticket_refs"]["T-1"]["short"] == "Port the edge");
    const first = talk["messages"][0]["id"].get!long;
    auto older = ask("GET", "/api/conversation/" ~ chat.to!string, manu, Json.undefined, ["before_id": (first + 1).to!string]);
    assert(older["messages"].length == 1 && older["messages"][0]["id"] == first);
    auto window = ask("GET", "/api/conversation/" ~ chat.to!string, manu, Json.undefined, ["around_id": first.to!string, "after": "1"]);
    assert(window["window"]["around_id"] == first && window["messages"].length == 2);
    assert(collectExceptionMsg(ask("GET", "/api/conversation/1", manu, Json.undefined, ["before_id": "x"])) == "Invalid before_id");
    assert(collectExceptionMsg(ask("GET", "/api/conversation/1", manu, Json.undefined, ["after": "2"])) == "before and after counts need around_id");
}

// "Check now", pressed in each of two companies of one server that share a sign-in. The route answers when what was
// found is in the company that asked, and the accounts list then shows it there: the time and the outcome, and of the
// reason only what is that company's to read.
unittest
{
    import core.atomic : atomicLoad, atomicOp;
    import core.time : MonoTime, msecs, seconds;
    import std.digest.sha : sha256Of;
    import std.file : mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import std.uuid : randomUUID;

    import vibe.core.core : setTimer;

    import headcount.agent : AccountKind, UsageReading;
    import headcount.company : testCompany;
    import headcount.company.accounts : AccountSpec;
    import headcount.company.host : Host, HostState;
    import headcount.company.org : Hire;
    import headcount.host.mailbox : Mailbox;
    import headcount.host.signins : FAILED_ELSEWHERE, SignIns;
    import headcount.host.usage : UsageWatch;
    import headcount.web.files : WebFiles;
    import headcount.web.server : Mount, testRequest, Web;
    import headcount.web.signin : Grant, Registration, SignIn;

    // A host as far as the route knows one: asked for a new reading, it asks its company's usage watch, as the real one does.
    static final class Reads : Host
    {
        UsageWatch watch;

        this(UsageWatch watch)
        {
            this.watch = watch;
        }

        HostState state() => HostState(1, "2026-01-01T00:00:00.000Z", true);
        void restart(StaffId by) {}
        void refreshUsage(string account = null)
        {
            watch.refresh(account, true);
        }

        size_t usagePending() => watch.pending;
    }

    const dir = buildPath(tempDir, "headcount-check-now-" ~ randomUUID().toString);
    mkdirRecurse(buildPath(dir, "app"));
    scope (exit) rmdirRecurse(dir);
    write(buildPath(dir, "app", "index.html"), "<p>app");
    auto acme = testCompany(), bolt = testCompany();
    scope (exit) acme.close();
    scope (exit) bolt.close();
    auto store = new SignIn(buildPath(dir, "auth.db"));
    scope (exit) store.close();
    store.hasher = (string password, const ubyte[] salt) => sha256Of(cast(const(ubyte)[]) password ~ salt).dup;
    Grant[] grants;
    foreach (i, company; [acme, bolt])
    {
        AccountSpec spec = {name: "main", provider: "claude", kind: AccountKind.profile, value: "C:/profiles/main"};
        company.accounts.define(spec);
        grants ~= Grant(0, i ? "bolt" : "acme", company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id.value);
    }
    store.createUser(Registration("manu", Nullable!string.init, "Manu", "correct horse battery"), Nullable!(Grant[])(grants));

    static struct Answer
    {
        string plan, error;
    }

    // What the client says next, and how often each company's host started it. A reading runs on a thread of its own:
    // the answer is changed only while none is running.
    Answer next;
    shared int[2] started;
    string[] said;
    auto signIns = new SignIns((line) { said ~= line; }, ["USERPROFILE": "C:/Users/op"]);
    auto mail = new Mailbox;
    UsageWatch watching(Company company, size_t which)
    {
        auto watch = new UsageWatch(company, mail, (line) { said ~= line; });
        watch.read = (const Account a, string[string] env, string cwd) {
            atomicOp!"+="(started[which], 1);
            UsageReading r;
            r.checked_at = now();
            r.ok = !next.error.length;
            if (r.ok) r.plan = next.plan;
            else r.error = next.error;
            return r;
        };
        // As a host joins: host/package.d.
        signIns.join(company, (string account) { watch.refresh(account); });
        watch.elsewhere = (const Account a, bool asked) => signIns.readElsewhere(company, a, asked);
        company.host.running = new Reads(watch);
        return watch;
    }

    auto watches = [watching(acme, 0), watching(bolt, 1)];

    // The hosts' passes, on the server's loop while the route waits: what the readers found is stored, and what the
    // companies have is compared. A real host compares every few seconds; here every pass does.
    string[] failures;
    long passes;
    void delegate() turn = {
        try
        {
            mail.drain();
            signIns.pass(MonoTime.currTime + (++passes * 10).seconds);
        }
        catch (Exception e) failures ~= e.msg;
    };
    auto ticking = setTimer(20.msecs, turn, true);
    scope (exit) ticking.stop();

    auto web = new Web(store, [Mount("acme", "Acme", acme), Mount("bolt", "Bolt", bolt)], new WebFiles(dir));
    web.routes = companyRoutes();
    const signedIn = web.serve(testRequest("POST", "/api/auth/login", null, `{"login":"manu","password":"correct horse battery"}`));
    const cookie = signedIn.headers["Set-Cookie"].matchFirst(ctRegex!`=([^;]+)`)[1].idup;

    // A company's accounts as the page reads them, and the line of `main` among them.
    string listed(string company)
    {
        const got = web.serve(testRequest("GET", "/api/company/" ~ company ~ "/accounts", cookie));
        assert(got.status == 200, got.text);
        return got.text.idup;
    }

    Json row(string company) => parseJsonString(listed(company))["accounts"][].filter!(r => r["name"] == "main").front;

    // Check now, pressed in a company: what the route answers, long before it would give up, and with no reading left running.
    string asked;
    Json checkNow(string company, int status)
    {
        asked = now();
        const from = MonoTime.currTime;
        const got = web.serve(testRequest("POST", "/api/company/" ~ company ~ "/accounts/refresh", cookie, `{"name":"main"}`));
        assert(got.status == status, got.text);
        assert(MonoTime.currTime - from < 30.seconds && !watches[0].pending && !watches[1].pending);
        return parseJsonString(got.text.idup);
    }

    bool since(Json at) => at.type == Json.Type.string && at.get!string >= asked;
    enum PRIVATE = "Claude Code could not be started: C:/companies/acme/tools/claude.cmd is not there";

    // Nobody is signed in, and no reading was ever taken. Pressed in the second company: the first reads, once, and
    // the route answers when the second has what it found. Both lists show it, with the time it was tried.
    next = Answer(null, "Not signed in");
    assert(checkNow("bolt", 400)["error"] == "The usage of main could not be read: Not signed in.");
    foreach (company; ["acme", "bolt"])
    {
        auto r = row(company);
        assert(r["usage"]["ok"] == false && r["usage"]["error"] == "Not signed in" && since(r["usage"]["checked_at"]) && since(r["checked_at"]), r.toString);
    }
    assert(row("acme")["usage"]["checked_at"] == row("bolt")["usage"]["checked_at"] && atomicLoad(started[0]) == 1 && atomicLoad(started[1]) == 0);

    // A reason that belongs to the company that read. Its own list has it; the other's says only that the reading
    // failed there; and whoever presses is answered in the words of their own company.
    next = Answer(null, PRIVATE);
    assert(checkNow("bolt", 400)["error"] == "The usage of main could not be read: " ~ FAILED_ELSEWHERE ~ ".");
    assert(row("bolt")["usage"]["error"] == FAILED_ELSEWHERE && since(row("bolt")["usage"]["checked_at"]) && row("acme")["usage"]["error"] == PRIVATE);
    assert(!listed("bolt").canFind("C:/companies") && !listed("bolt").canFind("could not be started"));
    assert(checkNow("acme", 400)["error"] == "The usage of main could not be read: " ~ PRIVATE ~ ".");
    assert(row("bolt")["usage"]["error"] == FAILED_ELSEWHERE && since(row("bolt")["usage"]["checked_at"]) && since(row("bolt")["checked_at"]));
    assert(!listed("bolt").canFind("C:/companies") && !listed("bolt").canFind("could not be started"));

    // Signed in again. Pressed in the second company, both have the new reading, and nothing of the failures.
    next = Answer("max", null);
    assert(checkNow("bolt", 200)["ok"] == true);
    foreach (company; ["acme", "bolt"])
    {
        auto r = row(company);
        assert(r["usage"]["ok"] == true && r["usage"]["plan"] == "max" && since(r["usage"]["checked_at"]) && since(r["checked_at"]), r.toString);
        assert(r["usage"]["failed_probe"].type != Json.Type.object, r.toString);
    }
    const good = row("acme")["usage"]["checked_at"].get!string;
    assert(row("bolt")["usage"]["checked_at"] == good);

    // A reading that fails after a good one. The figures stay in both, and the failure is noted beside them, with its
    // time, in each company's own words; the one who pressed is told so, and when what is shown was read.
    next = Answer(null, PRIVATE);
    assert(checkNow("bolt", 400)["error"] == "The usage of main could not be read: " ~ FAILED_ELSEWHERE ~ ". What is shown was read at " ~ good ~ ".");
    foreach (company; ["acme", "bolt"])
    {
        auto r = row(company);
        assert(r["usage"]["ok"] == true && r["usage"]["plan"] == "max" && r["usage"]["checked_at"] == good && since(r["checked_at"]), r.toString);
        assert(since(r["usage"]["failed_probe"]["at"]) && r["usage"]["failed_probe"]["error"] == (company == "acme" ? PRIVATE : FAILED_ELSEWHERE), r.toString);
    }
    assert(!listed("bolt").canFind("C:/companies") && !listed("bolt").canFind("could not be started"));

    // Every reading was taken by the first company, one for each time it was asked; none failed to be stored.
    assert(atomicLoad(started[0]) == 5 && atomicLoad(started[1]) == 0 && !failures.length, failures.to!string);
    assert(!said.any!(line => line.canFind("not stored")), said.to!string);
}

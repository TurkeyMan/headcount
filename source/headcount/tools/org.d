/// Tools for the organisation itself: who the caller is, who everyone is, roles and seats, and the accounts agents run on.
module headcount.tools.org;

import std.algorithm : filter, map;
import std.range : iota;
import std.array : array;
import std.conv : to;
import std.typecons : Nullable;

import vibe.data.json : Json;
import vibe.data.serialization : embedNullable;

import headcount.agent : AccountKind, MissingFigure, Plan;
import headcount.company.accounts : AccountSpec;
import headcount.company.memories : bounded, MEMORY_FETCH_HINT;
import headcount.company.org : Hire, StaffCard, StaffPatch;
import headcount.company.deletion : Deleted;
import headcount.company.workers : Spawn, Spawned, Workers;
import headcount.company.roles : ClonedRole, DefineRole, Grants, PairChoice, Roles;
import headcount.company.tickets : TicketQuery;
import headcount.company.types;
import headcount.tools : Caller, doc, optional, RefArg, requireManager, tool;
import headcount.wire : toWire;

alias thisModule = headcount.tools.org;

/// A checkout the server made for someone in their session home.
struct Worktree
{
    string name, repo, branch, path;
    Nullable!string ticket;
    string base_ref, base, session, state, created_at;
}

// The caller's checkouts that have not been removed.
private Worktree[] worktreesOf(ref Caller c)
{
    import std.path : baseName;

    return c.company.db.all("SELECT w.*, r.name AS repo, EXISTS (SELECT 1 FROM managed_worktree_ops o WHERE o.worktree_id=w.id AND o.op='remove' AND o.state='pending') AS removing
        FROM managed_worktrees w LEFT JOIN forge_account_repositories r ON r.account_id=w.account_id AND r.repo_id=w.repo_id
        WHERE w.staff_id=? AND w.removed_at IS NULL ORDER BY w.id", c.staff).map!((row) {
        const path = row["path"].get!string;
        Worktree w = {name: baseName(path), repo: row["repo"].type == Json.Type.string ? row["repo"].get!string : "repository " ~ row["repo_id"].get!string,
            branch: row["branch"].get!string, path: path, base_ref: row["base_ref"].get!string, base: row["base"].get!string, session: "S-" ~ row["session_id"].get!long.to!string,
            state: row["removing"].get!long ? "removing" : "active", created_at: row["created_at"].get!string};
        if (row["ticket_id"].type == Json.Type.int_) w.ticket = "T-" ~ row["ticket_id"].get!long.to!string;
        return w;
    }).array;
}

@tool("whoami", "Your identity, seats, managers, reports, side-context, assigned tickets and unread notice count. Start here when you wake up unsure of your state.")
Json whoami(ref Caller c)
{
    const me = c.company.org.staff(c.staff);
    auto o = toWire(c.company.org.describe(me));
    o["direct_reports"] = toWire(c.company.org.reportsOf(me).map!(s => "@" ~ s.handle).array);

    TicketId ticket;
    PositionId position;
    if (c.session)
    {
        const session = c.company.sessions.get(c.session);
        ticket = session.ticket_id.get(TicketId.init);
        position = session.position_id.get(PositionId.init);
    }
    const index = bounded(c.company.memories.indexFor(c.staff, ticket, position));
    o["my_context"] = toWire(index.personal);
    auto roles = Json.emptyObject, projects = Json.emptyObject;
    foreach (r; index.roles) roles[r.slug] = toWire(r.lines);
    foreach (p; index.projects) projects["P:" ~ p.slug] = toWire(p.lines);
    o["position_context"] = roles;
    o["project_context"] = projects;
    if (index.omitted.length) o["memory_omitted"] = index.omitted;
    o["memory_fetch"] = MEMORY_FETCH_HINT;

    o["assigned_tickets"] = toWire(c.company.tickets.list(TicketQuery(assignee: me.handle, open_only: true)));
    o["owned_tickets"] = toWire(c.company.tickets.list(TicketQuery(owner: me.handle, open_only: true)));
    o["worktrees"] = toWire(worktreesOf(c));
    o["unread_notices"] = c.company.events.inbox(c.staff).length;
    return o;
}

struct StaffList
{
    @optional bool include_retired;
}

@tool("staff_list", "Everyone in the organisation: handle, kind (agent/human), positions, who they report to, and what they are working on.")
StaffCard[] staffList(ref Caller c, StaffList a)
{
    return c.company.org.staffList(a.include_retired).map!(s => c.company.org.describe(s)).array;
}

struct PairArg
{
    long account_id;
    string model;
    @doc("A reasoning effort reported for the chosen account/model, or null to inherit effort.") Change!string effort;
}

struct PositionDefine
{
    string slug;
    Nullable!string title;
    @doc("What the role is responsible for") Nullable!string description;
    @doc("Standing instructions given to any agent occupying this position") Nullable!string role_prompt;
    @doc("Legacy model IDs eligible on any compatible account. Prefer exact account/model pairs.") Nullable!(string[]) worker_models;
    @doc("Exact account/model pairs eligible for new role sessions. Use the account ID and a model listed by account_list. With no role choices, each available account contributes its default model.")
    Nullable!(PairArg[]) worker_model_pairs;
    @doc("Slug of the position this one reports to") Nullable!string reports_to;
    Nullable!PositionKind kind;
    @doc(`Legacy role model entry. Prefer an exact account/model pair. "" clears it.`) Nullable!string model;
    @doc(`Legacy account for the role model entry. Prefer an exact account/model pair. "" clears it.`) Nullable!string account;
    Nullable!bool can_manage;
    @doc("Topics this role is the authority on (repos, subsystems, domains), so others can find its occupants with who_knows") Nullable!(string[]) expertise;
    @doc("Network access for agents in this role: false removes it, true or null (the default) leaves it on. The operator setting HARNESS_CODEX_NETWORK=off still wins. Applies from each session's next turn, except in a company whose turns run through a coordinated provider, where it is stored but not applied.")
    Change!bool network;
    @doc(`Slug of the project this role works in: its guidance is the default prompt context and the default project for tickets its agents file. "" makes the role company-wide.`)
    Nullable!string project;
    @doc("Allow agents working in this role to send and reply in chats with companies this one is paired with. Defaults to false, including on clones.") Nullable!bool cross_company_send;
    @doc("Shell access for native Codex and Gemini. null inherits the Codex default. Gemini approves native tool requests only when set to full. Human managers only. Applies on the next turn.")
    Change!CodexSandbox codex_sandbox;
    @doc("What happens to an agent's waiting work when its account runs out of quota. off or null (the default): it waits for the account. swap: the same session moves to another eligible account/model from this role, keeping its history. handover: a fresh session of the same agent starts there from a host-written brief. Agents whose own account is set, or whose account and model are pinned, always wait. Not applied in a company whose turns run through a coordinated provider.")
    Change!ExhaustionMigration exhaustion_migration;
    @doc("The model_choices_version you read the role with, or empty when there was none: if its accounts or models were changed since, nothing is saved")
    Nullable!string expected_model_choices_version;
}

@tool("position_define", `Create or update a position (role). Requires management rights. kind "worker" makes it a pool that worker_spawn draws temporary staff from.`)
string positionDefine(ref Caller c, PositionDefine a)
{
    requireManager(c);
    if (a.worker_models.get(null).length > 50) fail("Bad arguments for position_define: worker_models: Too big: expected array to have <=50 items");
    if (a.codex_sandbox.given && !c.company.org.canManageCodexSandbox(c.company.org.staff(c.staff)))
        fail("Shell access can only be set by a human manager for roles run by the local Host.");
    DefineRole p = {
        slug: a.slug, title: a.title, description: a.description, role_prompt: a.role_prompt, reports_to: a.reports_to, kind: a.kind, model: a.model, can_manage: a.can_manage,
        account: a.account, expertise: a.expertise, worker_models: a.worker_models, network: a.network, codex_sandbox: a.codex_sandbox,
        exhaustion_migration: a.exhaustion_migration, cross_company_send: a.cross_company_send, project: a.project, expected: a.expected_model_choices_version,
    };
    if (!a.worker_model_pairs.isNull)
    {
        PairChoice[] pairs;
        foreach (i, pair; a.worker_model_pairs.get)
        {
            if (pair.account_id <= 0) fail("Bad arguments for position_define: worker_model_pairs." ~ i.to!string ~ ".account_id: Too small: expected number to be >0");
            if (pair.model.length > 200) fail("Bad arguments for position_define: worker_model_pairs." ~ i.to!string ~ ".model: Too big: expected string to have <=200 characters");
            pairs ~= PairChoice(AccountId(pair.account_id), pair.model, pair.effort);
        }
        p.worker_model_pairs = pairs;
    }
    const role = c.company.roles.define(p);
    return "Position " ~ role.slug ~ ` "` ~ role.title ~ `" saved`;
}

struct PositionClone
{
    @doc("Slug of the role to copy") string source;
    @doc("Slug for the new role") string slug;
    @doc("Title for the new role") string title;
}

@tool("position_clone", "Create a role as a copy of another: same reporting line, kind, project, prompt, responsibilities, review criteria, management rights, account/model choices with effort, network, quota handling and expertise. Occupants, side-context and cross-company sending permission are not copied. Shell access is copied only when you may set it, and extra folders only when a human clones. Requires management rights.")
ClonedRole positionClone(ref Caller c, PositionClone a)
{
    requireManager(c);
    if (a.slug.length > 60) fail("Bad arguments for position_clone: slug: Too big: expected string to have <=60 characters");
    if (a.title.length > 200) fail("Bad arguments for position_clone: title: Too big: expected string to have <=200 characters");
    const me = c.company.org.staff(c.staff);
    // The same authority that sets each grant directly: shell access as position_define does, folders as a person on the Roles page does.
    return c.company.roles.clone(c.staff, a.source, a.slug, a.title, Grants(c.company.org.canManageCodexSandbox(me), me.kind == StaffKind.human));
}

struct StaffHire
{
    string handle;
    Nullable!string name;
    StaffKind kind;
    @doc("Position slug") string position;
    @doc("Individual character/working style, beyond the role prompt") Nullable!string persona;
    @doc("Agents only, with model: an explicit account|model pair used exactly as chosen, outside the role's list. Its sessions wait while that account is held or out of quota. Omit both for automatic selection")
    Nullable!string account;
    @doc("Agents only, with account: the model of the explicit pair") Nullable!string model;
    @doc("Reasoning effort saved for the explicit pair; needs account and model") Nullable!string effort;
}

@tool("staff_hire", "Add a standing staff member (agent or human) and seat them in a position. Requires management rights. For temporary task workers use worker_spawn.")
StaffCard staffHire(ref Caller c, StaffHire a)
{
    requireManager(c);
    Hire p = {handle: a.handle, name: a.name.get(null), kind: a.kind, position: a.position, persona: a.persona.get(null), by: c.staff, account: a.account.get(null),
        model: a.model.get(null), effort: a.effort.get(null)};
    return c.company.org.describe(c.company.org.hire(p));
}

struct SeatAssign
{
    string handle, position;
    @doc("ISO date/time the seat ends (e.g. a human covering for a day)") Nullable!string until;
    @optional bool remove;
}

@tool("seat_assign", "Seat an existing staff member in a position, or end their seat. A position can have several occupants and a person several seats. Requires management rights.")
string seatAssign(ref Caller c, SeatAssign a)
{
    requireManager(c);
    const s = c.company.org.staff(a.handle);
    if (a.remove)
    {
        c.company.org.unseat(s.id, a.position);
        return "@" ~ s.handle ~ " left " ~ a.position;
    }
    c.company.org.seat(s.id, a.position, a.until);
    return "@" ~ s.handle ~ " seated in " ~ a.position ~ (a.until.get("").length ? " until " ~ a.until.get : "");
}

struct StaffSet
{
    string handle;
    Nullable!string model, account;
    @doc("A reasoning effort reported for the chosen account/model, or null to inherit effort.") Change!string effort;
    Nullable!string persona, name;
    @doc("Topics this person holds context on") Nullable!(string[]) expertise;
    @doc("Network access for this agent, whatever their role says: true or false; null takes the role's. The operator setting HARNESS_CODEX_NETWORK=off still wins. Nobody sets their own.") Change!bool network;
    @doc("Shell access for this agent on native Codex and Gemini, whatever their role says: confined or full; null takes the role's. Human managers only.") Change!CodexSandbox codex_sandbox;
}

@tool("staff_set", `Change a staff member's own settings: model and account (overriding their position's defaults; "" clears the override), shell and network access, persona, or name. Model and account apply from the next session. Effort applies from the next turn when the live session inherits it. Shell and network access apply from the next turn. Explicit names are trimmed, must be 1–120 characters and contain no control characters; omit name to keep it. Handles never change. Requires management rights.`)
StaffCard staffSet(ref Caller c, StaffSet a)
{
    requireManager(c);
    if (a.effort.given && !a.effort.value.isNull && (a.effort.value.get.length < 1 || a.effort.value.get.length > 40))
        fail("Bad arguments for staff_set: effort: String must contain " ~ (a.effort.value.get.length ? "at most 40" : "at least 1") ~ " character(s)");
    if (a.codex_sandbox.given && !c.company.org.canManageCodexSandbox(c.company.org.staff(c.staff)))
        fail("Shell access can only be set by a human manager.");
    if (a.network.given && c.company.org.staff(a.handle).id == c.staff) fail("Your own network access is for your manager to set.");
    return c.company.org.describe(c.company.org.set(a.handle, StaffPatch(a.model, a.account, a.effort, a.persona, a.name, a.expertise, a.network, a.codex_sandbox)));
}

struct WorkerSpawn
{
    @doc("Worker-pool position slug (see org_chart)") string position;
    @doc("Ticket to hand over, e.g. T-12") Nullable!RefArg ticket;
    @doc("Additional context for the ticket, or the task if there is no ticket") Nullable!string brief;
    @doc("Model for this worker, overriding the pool default (e.g. a stronger model for a hard ticket)") Nullable!string model;
    @doc("Account for this worker (see account_list), overriding the pool default. The account decides the runtime, so pick a model that account offers") Nullable!string account;
    @doc("A reasoning effort reported for the chosen account/model, or null to inherit effort.") Change!string effort;
}

@tool("worker_spawn", "Spawn a temporary worker agent from a worker-pool position to take a ticket and work it to completion in its own session. Record the problem, constraints and desired outcome on the ticket. The worker owns the approach. You stay the ticket owner and are notified when it is blocked, revised, or ready for review. Requires management rights, except that the owner or assignee of an epic may spawn workers for that epic's sub-tickets; the worker then reports to you.")
Spawned workerSpawn(ref Caller c, WorkerSpawn a)
{
    if (a.effort.given && !a.effort.value.isNull && (a.effort.value.get.length < 1 || a.effort.value.get.length > 40))
        fail("Bad arguments for worker_spawn: effort: String must contain " ~ (a.effort.value.get.length ? "at most 40" : "at least 1") ~ " character(s)");
    Spawn p = {by: c.staff, position: a.position, ticket: a.ticket.isNull ? TicketId.init : TicketId(a.ticket.get.id), brief: a.brief.get(null), model: a.model.get(null),
        account: a.account.get(null), effort: a.effort.given ? a.effort.value : Nullable!string.init};
    return c.company.workers.spawn(p);
}

struct PositionDelete
{
    string slug;
    @doc("Reject deletion if the slug now belongs to a different position ID.") Nullable!long expected_position_id;
    @doc("Exact current occupant handles. Omit for a vacant role.") Nullable!(string[]) expected_occupants;
}

@tool("position_delete", "Remove a role while retaining historical records. Requires management rights. Supply the exact current occupants to retire an occupied worker pool. Agents with pending work or sessions that are not quiescent prevent removal.")
Roles.Removed positionDelete(ref Caller c, PositionDelete a)
{
    if (!a.expected_position_id.isNull && a.expected_position_id.get < 1) fail("Bad arguments for position_delete: expected_position_id: Too small: expected number to be >0");
    return c.company.roles.remove(c.staff, a.slug, a.expected_occupants.get(null), PositionId(a.expected_position_id.get(0)));
}

struct StaffPause
{
    string handle;
    @doc("false resumes") Nullable!bool paused;
    @doc("Stop a turn in progress at once instead of letting it finish") Nullable!bool now;
}

@tool("staff_pause", "Pause or resume an agent. Paused, nothing of theirs runs: no session starts, notices to them wait unread, and their session is kept to carry on when resumed. By default a turn in progress finishes first; now=true stops it at once (it may be cut off mid-tool, so prefer the default). Their manager gets a quiet notice. For humans and the agent's own managers.")
string staffPause(ref Caller c, StaffPause a)
{
    return c.company.org.setPaused(c.staff, a.handle, a.paused.get(true), a.now.get(false));
}

struct Handle
{
    string handle;
}

@tool("staff_retire", "Retire a temporary worker for good. Sticky: mentions, messages, reassignment and review affinity no longer revive them, and they cannot take a seat. Refused while they are working, have a queued turn or a delivery in progress, or still hold open tickets, review checks, requests waiting on their answer, reports or a project. Open decisions and assistance requests they asked are withdrawn in the same step (listed as withdrawn) and their side-chats concluded. An idle session is closed with its home kept; their subscriptions are removed. History, handle and records are kept. For humans and the worker's own managers.")
Workers.Retired staffRetire(ref Caller c, Handle a)
{
    return c.company.workers.retire(c.staff, a.handle);
}

@tool("staff_delete", "Delete a worker and their records for good (D-118), in one step. A worker not yet retired is retired first, with every staff_retire guard, in the same transaction. Removes their sessions and transcripts (including the runtime's own copies), session homes, seats, notices, subscriptions, personal side-context, rest notes and expertise. What others rely on (messages, tickets, reviews, landings, cost, decisions, KB history) stays, attributed to their tombstone: renamed @deleted-worker-<id> and shown as \"Deleted worker\". Their handle is never reissued; text that mentions it is not rewritten. Refused, writing nothing, while they are working, have a queued turn, a delivery in progress or undelivered notices, or hold open tickets, review checks, decisions, a pending landing or review round, reports, a project or a standing role; the refusal says what to resolve. Cannot be undone. Humans only.")
Deleted staffDelete(ref Caller c, Handle a)
{
    return c.company.deletion.remove(c.staff, a.handle);
}

@tool("staff_restore", "Restore a retired temporary worker, whether they finished naturally or were retired with staff_retire. They return to their last worker pool with the same handle and history, and no turn is started. If their last session can still be continued warm it reopens idle (continued_session); otherwise their next message or assignment starts a session. Subscriptions and requests removed at retirement stay removed. Refused for deleted workers, a missing or deleted pool, and workers who handed their work over to another agent. For humans and the worker's own managers, including those above their former pool.")
Workers.Restored staffRestore(ref Caller c, Handle a)
{
    return c.company.workers.restore(c.staff, a.handle);
}

/// An account as account_list shows it.
struct AccountLine
{
    AccountId id;
    string name, provider;
    AccountKind kind;
    string note;
    @embedNullable Nullable!bool disabled;
    @embedNullable Nullable!string disabled_at, disabled_reason;
    Nullable!string default_model;
    Nullable!bool signed_in; /// null when it has never been read
    bool runnable;
    @embedNullable Nullable!string no_runtime_reason, error;
    @embedNullable Nullable!Plan plan;
    @embedNullable Nullable!string quota_bucket, parent_account;
    string[] limits; /// "5-hour 12% used"
    @embedNullable Nullable!(MissingFigure[]) unavailable, not_applicable;
    string[] models;
    string[][string] model_effort; /// the efforts each model takes, where it reports any
}

@tool("account_list", "The registered accounts, each with its provider (claude, codex or gemini), whether agent sessions can run on it, the models it offers and its current usage limits. Usage a credential cannot read is listed under unavailable, never as zero. An account is a named sign-in; secrets are never stored or shown.")
AccountLine[] accountList(ref Caller c)
{
    import std.format : format;

    return c.company.accounts.all.map!((a) {
        auto v = c.company.accounts.view(a);
        AccountLine line = {id: v.id, name: v.name, provider: v.provider, kind: v.kind, note: v.note, runnable: v.runnable, no_runtime_reason: v.no_runtime_reason, plan: v.plan,
            default_model: v.default_model};
        if (v.disabled)
        {
            line.disabled = true;
            line.disabled_at = v.disabled_at;
            line.disabled_reason = v.disabled_reason;
        }
        if (!v.quota_bucket.isNull)
        {
            line.quota_bucket = v.quota_bucket;
            line.parent_account = v.parent_account;
        }
        if (v.usage.isNull) return line;
        auto u = v.usage.get;
        if (!line.default_model.get("").length) line.default_model = u.default_model;
        line.signed_in = u.ok;
        if (!u.ok && u.error.get("").length) line.error = u.error;
        line.limits = u.windows.map!(w => w.label ~ " " ~ (w.used_pct.isNull ? "?" : format("%.15g", w.used_pct.get)) ~ "% used").array;
        if (u.unavailable.length) line.unavailable = u.unavailable.dup;
        if (u.not_applicable.length) line.not_applicable = u.not_applicable.dup;
        line.models = u.models.map!(m => m.id).array;
        foreach (m; u.models)
            if (m.effort_levels.length) line.model_effort[m.id] = m.effort_levels.dup;
        return line;
    }).array;
}

enum Provider : string
{
    claude = "claude",
    codex = "codex",
    gemini = "gemini",
}

struct AccountDefine
{
    string name;
    Nullable!Provider provider;
    Nullable!AccountKind kind;
    Nullable!string value, note;
    @doc("The model to offer when a role has no configured pairs. Leave blank to use the provider default.") Nullable!string default_model;
    @doc(`Antigravity sign-ins only: the Google plan, "custom" with plan_usd_month, or "" to clear. It prices the estimated subscription allocation of turns from the next cluster on.`)
    Nullable!string plan;
    @doc(`Monthly USD for plan "custom"`) Change!double plan_usd_month;
    @doc("true retires the account: it stays as history (sessions, usage and ledger keep pointing at it) but nothing selects it and naming it is refused. Refused while a person or role still names it; clear those first. false re-enables it.")
    Nullable!bool disabled;
    @doc("Why it is disabled, shown with the account") Nullable!string disabled_reason;
}

@tool("account_define", `Register or update an account. kind "default" uses the machine sign-in. kind "config_dir" uses a separate profile directory. Gemini sign-ins use Antigravity and create a companion account for Claude and GPT quota. Configure the sign-in and Google plan on the primary account. kind "api_key_env" (Claude or Gemini) takes the NAME of an environment variable, never the key. Gemini API keys list models only. Requires management rights.`)
Json accountDefine(ref Caller c, AccountDefine a)
{
    requireManager(c);
    void atMost(string name, Nullable!string value, size_t limit)
    {
        if (value.get("").length > limit) fail("Bad arguments for account_define: " ~ name ~ ": Too big: expected string to have <=" ~ limit.to!string ~ " characters");
    }

    atMost("default_model", a.default_model, 200);
    atMost("plan", a.plan, 40);
    atMost("disabled_reason", a.disabled_reason, 300);
    const price = a.plan_usd_month.value;
    if (!price.isNull && price.get < 0) fail("Bad arguments for account_define: plan_usd_month: Too small: expected number to be >=0");
    if (!price.isNull && price.get > 99_999) fail("Bad arguments for account_define: plan_usd_month: Too big: expected number to be <=99999");
    AccountSpec spec = {name: a.name, provider: a.provider.isNull ? Nullable!string.init : Nullable!string(cast(string) a.provider.get), kind: a.kind, value: a.value,
        note: a.note, default_model: a.default_model, plan: a.plan, plan_usd_month: price};
    auto change = c.company.accounts.manage(c.staff, spec, a.disabled, a.disabled_reason);
    auto o = toWire(c.company.accounts.view(change.account));
    if (change.live_sessions.length) o["live_sessions_left_running"] = toWire(change.live_sessions);
    return o;
}

struct AccountDelete
{
    string name;
}

@tool("account_delete", "Remove an account. Remove the primary Antigravity account to remove both quota accounts. Roles retain unavailable model entries for deleted accounts. Requires management rights.")
string accountDelete(ref Caller c, AccountDelete a)
{
    requireManager(c);
    c.company.accounts.remove(a.name);
    return "Deleted";
}

unittest
{
    import std.algorithm : canFind;
    import std.exception : collectExceptionMsg;

    import headcount.company : testCompany, testPosition;
    import headcount.company.tickets : CreateTicket;
    import headcount.tools : allTools;

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    auto tools = allTools();
    auto asManu = Caller(company, manu);
    string text(ref Caller c, string name, Json args = Json.undefined) => tools.call(c, name, args).text;

    // A role, then someone hired into it; a second role as a copy.
    assert(text(asManu, "position_define", Json(["slug": Json("coder"), "title": Json("Coder"), "expertise": Json([Json("d")]), "network": Json(false)])) == `Position coder "Coder" saved`);
    assert(collectExceptionMsg(text(asManu, "position_define", Json(["slug": Json("x"), "title": Json("X"), "kind": Json("pool")])))
        == "Bad arguments for position_define: kind: Invalid option: expected one of \"standing\"|\"worker\"");
    auto hired = tools.call(asManu, "staff_hire", Json(["handle": Json("ada"), "kind": Json("agent"), "position": Json("coder")])).value;
    assert(hired["handle"] == "@ada" && hired["positions"][0] == "Coder (coder)" && hired["expertise"][0] == "d" && hired["model"].type == Json.Type.string);
    auto ada = Caller(company, company.org.staff("ada").id);
    assert(collectExceptionMsg(text(ada, "position_define", Json(["slug": Json("y"), "title": Json("Y")]))) == "Your position does not carry management rights for this. Ask your manager.");
    auto copy = tools.call(asManu, "position_clone", Json(["source": Json("coder"), "slug": Json("tester"), "title": Json("Tester")])).value;
    assert(copy["position"] == "tester" && copy["cloned_from"] == "coder");

    // Seats come and go.
    assert(text(asManu, "seat_assign", Json(["handle": Json("ada"), "position": Json("tester"), "until": Json("2027-01-01")])) == "@ada seated in tester until 2027-01-01");
    assert(text(asManu, "seat_assign", Json(["handle": Json("ada"), "position": Json("tester"), "remove": Json(true)])) == "@ada left tester");

    // Who am I: the card, memories, tickets and unread notices together.
    company.tickets.create(CreateTicket(by: manu, title: "Write the store", assignee: "ada"));
    company.memories.set(company.org.staff("ada"), "me", "build", "Use dub.");
    auto me = tools.call(ada, "whoami").value;
    assert(me["handle"] == "@ada" && me["my_context"][0] == "build: Use dub." && me["assigned_tickets"].length == 1 && me["owned_tickets"].length == 0);
    assert(me["worktrees"].length == 0 && me["unread_notices"].get!long >= 1 && me["memory_fetch"].get!string.length && me["direct_reports"].length == 0);
    auto everyone = tools.call(asManu, "staff_list", Json.emptyObject).value;
    assert(everyone.length == 2 && everyone[0]["kind"] == "human" && everyone[0]["model"].type == Json.Type.undefined);

    // A person's own settings: a name, a persona, expertise; a manager's to change.
    auto renamed = tools.call(asManu, "staff_set", Json(["handle": Json("ada"), "name": Json(" Ada L. "), "expertise": Json([Json("sqlite")])])).value;
    assert(renamed["name"] == "Ada L." && renamed["expertise"].byValue.canFind!(t => t == "sqlite") && company.org.staff("ada").name_custom == 1);
    assert(collectExceptionMsg(text(asManu, "staff_set", Json(["handle": Json("ada"), "name": Json("  ")]))) == "Name must be 1–120 characters with no control characters.");
    // What they may reach is a person's to say, their network a manager's, and never their own.
    assert(collectExceptionMsg(text(asManu, "staff_set", Json(["handle": Json("ada"), "codex_sandbox": Json("full")]))) == "Shell access can only be set by a human manager.");
    text(asManu, "position_define", Json(["slug": Json("lead"), "title": Json("Lead"), "can_manage": Json(true)]));
    text(asManu, "seat_assign", Json(["handle": Json("manu"), "position": Json("lead")]));
    text(asManu, "staff_set", Json(["handle": Json("ada"), "network": Json(false), "codex_sandbox": Json("full")]));
    assert(company.org.staff("ada").network.get == 0 && company.org.staff("ada").codex_sandbox.get == CodexSandbox.full);
    text(asManu, "staff_set", Json(["handle": Json("ada"), "name": Json("Ada L.")]));
    assert(company.org.staff("ada").network.get == 0 && company.org.staff("ada").codex_sandbox.get == CodexSandbox.full);
    text(asManu, "staff_set", Json(["handle": Json("ada"), "network": Json(null), "codex_sandbox": Json(null)]));
    assert(company.org.staff("ada").network.isNull && company.org.staff("ada").codex_sandbox.isNull);
    assert(collectExceptionMsg(text(asManu, "staff_set", Json(["handle": Json("manu"), "codex_sandbox": Json("full")]))) == "@manu is a human; only agents have shell and network access.");
    company.db.run("UPDATE positions SET can_manage=1 WHERE slug='coder'");
    assert(collectExceptionMsg(text(ada, "staff_set", Json(["handle": Json("ada"), "network": Json(true)]))) == "Your own network access is for your manager to set.");
    assert(collectExceptionMsg(text(ada, "staff_set", Json(["handle": Json("ada"), "codex_sandbox": Json("full")]))) == "Shell access can only be set by a human manager.");
    company.db.run("UPDATE positions SET can_manage=0 WHERE slug='coder'");
    assert(collectExceptionMsg(text(ada, "staff_set", Json(["handle": Json("ada"), "persona": Json("terse")]))) == "Your position does not carry management rights for this. Ask your manager.");

    // Spawning is for managers and epic leads, and needs something to do.
    assert(collectExceptionMsg(text(ada, "worker_spawn", Json(["position": Json("coder"), "brief": Json("Count rows.")]))) == "Your position is not allowed to spawn workers. Ask your manager.");

    assert(text(asManu, "staff_pause", Json(["handle": Json("ada")])) == "Paused @ada. No session of theirs will start until they are resumed.");
    assert(text(asManu, "staff_pause", Json(["handle": Json("ada")])) == "@ada is already paused." && company.org.staff("ada").status == StaffStatus.paused);
    assert(text(asManu, "staff_pause", Json(["handle": Json("ada"), "paused": Json(false)])) == "Resumed @ada.");
    assert(collectExceptionMsg(text(ada, "staff_pause", Json(["handle": Json("ada")]))) == "Only a human or @ada's manager can pause or resume them.");
    assert(collectExceptionMsg(text(asManu, "staff_retire", Json(["handle": Json("manu")]))) == "@manu is a human; only agents can be retired here.");
    assert(collectExceptionMsg(text(asManu, "staff_restore", Json(["handle": Json("ada")]))) == "@ada is not retired.");
    assert(collectExceptionMsg(text(ada, "staff_delete", Json(["handle": Json("manu")]))) == "Only a human can delete a worker.");
    assert(collectExceptionMsg(text(asManu, "staff_delete", Json(["handle": Json("manu")]))) == "@manu is a human; only agents can be deleted.");

    // Accounts: defined, listed, removed.
    auto made = tools.call(asManu, "account_define", Json(["name": Json("spare"), "provider": Json("claude"), "kind": Json("config_dir"), "value": Json("C:/profiles/spare")])).value;
    assert(made["name"] == "spare" && made["provider"] == "claude" && made["kind"] == "config_dir");
    assert(collectExceptionMsg(text(ada, "account_define", Json(["name": Json("mine")]))) == "Your position does not carry management rights for this. Ask your manager.");
    auto listed = tools.call(ada, "account_list").value;
    bool has(Json accounts, string name) => accounts.byValue.canFind!(a => a["name"] == name);
    assert(has(listed, "spare") && listed[0]["disabled"].type == Json.Type.undefined && listed[0]["models"].type == Json.Type.array);
    assert(text(asManu, "account_delete", Json(["name": Json("spare")])) == "Deleted" && !has(tools.call(ada, "account_list").value, "spare"));
}

unittest
{
    import headcount.company.memories : BoundedIndex, MemoryEntry, MemoryIndex;

    // A long index is cut to its budget: a scope cut short points to its full list, and scopes with no room are named.
    MemoryEntry[] many(size_t n) => iota(n).map!(i => MemoryEntry("k" ~ i.to!string, "s", 1, i == 0)).array;
    auto b = bounded(MemoryIndex(many(45), [MemoryIndex.Role("coder", "Coder", many(40)), MemoryIndex.Role("idle", "Idle", null), MemoryIndex.Role("late", "Late", many(2))]));
    assert(b.personal.length == 41 && b.personal[0] == "k0 — s (1 chars)" && b.personal[1] == "k1: s" && b.personal[40] == `… 5 more; context_get with scope "me" and no key lists them all`);
    assert(b.roles.length == 1 && b.roles[0].lines.length == 40);
    assert(b.omitted == `… 2 more memories in 1 more scope ("late"); context_get with a scope and no key lists its memories`);
}

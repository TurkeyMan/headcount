/**
 * Git worktrees the host makes for workers.
 *
 * A managed worktree is a checkout of a project's linked repository, placed in a folder of the worker's
 * session home and made from the host's own mirror, so that the worker needs no credentials. A requested
 * worktree is the older kind: a checkout for one ticket, in a directory an operator approved.
 *
 * Nothing here runs Git. Each request is checked and queued; the host, which alone holds credentials, does
 * the work and records its answer, which is then read back by the number the request returned.
 */
module headcount.company.worktrees;

import std.algorithm : all, any, canFind, endsWith, filter, map, startsWith;
import std.array : array, join, replace, split;
import std.ascii : isAlphaNum;
import std.conv : to;
import std.path : absolutePath, baseName, buildNormalizedPath, buildPath, driveName, isRooted;
import std.string : toLower;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.db : DB, found, now;
import headcount.company : Company;
import headcount.company.types;

/// A managed worktree as stored.
struct ManagedWorktree
{
    long id;
    StaffId staff_id;
    SessionId session_id;
    ProjectId project_id;
    Nullable!TicketId ticket_id;
    long account_id;
    string repo_id;
    string home, path, branch, base_ref, base, created_at;
    Nullable!string removed_at, pushed_branch, pushed_head;
}

/// Which repository a worktree is wanted of, as far as the caller says.
struct WorktreeSource
{
    string project; /// "P:slug"; else the ticket's project, else the caller's role's
    string repository; /// owner/name, a bare name or its number; else the project's only one
    Nullable!TicketId ticket; /// an open ticket assigned to the caller; else their session's
}

private bool isName(string s)
{
    return s.length >= 1 && s.length <= 64 && s[0] < 128 && isAlphaNum(s[0]) && s.all!(c => c < 128 && (isAlphaNum(cast(char) c) || c == '.' || c == '_' || c == '-'));
}

// A name Windows keeps for a device, whatever extension follows.
private bool isDeviceName(string part)
{
    import std.regex : matchFirst, regex;

    static immutable devices = ["con", "prn", "aux", "nul"];
    auto stem = part.toLower;
    foreach (i, dchar c; stem)
        if (c == '.')
        {
            stem = stem[0 .. i];
            break;
        }
    if (devices.canFind(stem)) return true;
    return !stem.matchFirst(regex(`^(?:com|lpt)[1-9¹²³]$`)).empty;
}

/// Refuse a name that is not a plain folder name a worktree can take.
string checkWorktreeName(string name)
{
    if (!isName(name) || name.endsWith(".") || isDeviceName(name) || name.toLower == ".git" || name.toLower == "node_modules")
        fail(`Use a plain folder name for the worktree (letters, digits, ".", "_" or "-"; no paths).`);
    return name;
}

/// Refuse a name Git would not take for a branch.
string checkBranch(string branch)
{
    const sound = branch.length >= 1 && branch.length <= 200 && branch.all!(c => c < 128 && (isAlphaNum(cast(char) c) || "._/-".canFind(c))) && branch[0] != '-' && branch[0] != '/'
        && branch[$ - 1] != '/' && branch[$ - 1] != '.' && !branch.canFind("..") && !branch.canFind("//") && !branch.canFind("@{") && !branch.canFind("/.")
        && !branch.endsWith(".lock") && !branch.canFind(".lock/");
    if (!sound) fail("Use a valid Git branch name.");
    return branch;
}

// A path as one name for one place: absolute, without "." or "..", and on Windows without regard to case.
private string pathKey(string path)
{
    const p = buildNormalizedPath(absolutePath(path));
    version (Windows) return p.toLower;
    else return p;
}

private bool samePath(string a, string b) => pathKey(a) == pathKey(b);

final class Worktrees
{
    private Company company;
    private DB db;

    /// The projects an operator configured a backing repository for, which the host says when it starts.
    string[] requestable;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// The caller's session, which has to be theirs, alive, and to have a home for the worktree to go in.
    Session callerSession(StaffId by, SessionId session)
    {
        if (!session) fail("Managed worktrees live in a session home. Call this from your active session.");
        const s = company.sessions.get(session);
        if (company.org.staff(by).status != StaffStatus.active || s.staff_id != by
            || ![SessionStatus.queued, SessionStatus.running, SessionStatus.idle].canFind(s.status) || !s.home_dir.get("").length)
            fail("Managed worktrees need your active session and its home.");
        return s;
    }

    private static struct Chosen
    {
        Project project;
        Nullable!TicketId ticket;
    }

    // The project a caller may use: their role's, any at all for a company-wide role, or that of an open ticket assigned to them.
    private Chosen projectFor(StaffId by, const Session s, WorktreeSource from)
    {
        auto roles = s.position_id.isNull ? company.org.seatsOf(by) : [company.org.position(s.position_id.get)];
        Nullable!Ticket ticket;
        if (!from.ticket.isNull) ticket = company.tickets.get(from.ticket.get);
        else if (!s.ticket_id.isNull) ticket = company.tickets.get(s.ticket_id.get);
        const mine = !ticket.isNull && ticket.get.assignee_id == Nullable!StaffId(by) && ticket.get.status != TicketStatus.done && ticket.get.status != TicketStatus.cancelled;
        if (!from.ticket.isNull && !mine) fail("Name an open ticket assigned to you.");
        Project project;
        auto scoped = roles.filter!(r => !r.project_id.isNull);
        if (from.project.length) project = company.projects.get(from.project);
        else if (!ticket.isNull && !ticket.get.project_id.isNull) project = company.projects.get(ticket.get.project_id.get);
        else if (!scoped.empty) project = company.projects.get(scoped.front.project_id.get);
        else fail("Name the project whose repository you need.");
        if (project.status != ProjectStatus.active) fail("P:" ~ project.slug ~ " is not active.");
        const allowed = roles.any!(r => r.project_id.isNull || r.project_id.get == project.id) || (mine && ticket.get.project_id == Nullable!ProjectId(project.id));
        if (!allowed) fail("Your role and assigned tickets do not cover P:" ~ project.slug ~ ".");
        return Chosen(project, mine ? Nullable!TicketId(ticket.get.id) : Nullable!TicketId.init);
    }

    /// The repositories a session may have worktrees of, by their IDs.
    string[] repositories(const Session s)
    {
        import std.algorithm : canFind;

        auto roles = s.position_id.isNull ? company.org.seatsOf(s.staff_id) : [company.org.position(s.position_id.get)];
        const everywhere = roles.any!(r => r.project_id.isNull);
        Nullable!ProjectId[] projects = roles.map!(r => r.project_id).array;
        foreach (row; db.all("SELECT project_id FROM tickets WHERE assignee_id=? AND project_id IS NOT NULL AND status NOT IN ('done','cancelled')", s.staff_id))
            projects ~= Nullable!ProjectId(ProjectId(row["project_id"].get!long));
        string[] ids;
        foreach (row; db.all("SELECT id FROM projects WHERE status='active'"))
        {
            const id = ProjectId(row["id"].get!long);
            if (!everywhere && !projects.canFind!(p => !p.isNull && p.get == id)) continue;
            foreach (link; company.forgeAccounts.links(id))
                if (!ids.canFind(link["repo_id"].get!string)) ids ~= link["repo_id"].get!string;
        }
        return ids;
    }

    private static struct Linked
    {
        long account;
        string id, name;
    }

    private Linked repositoryFor(const Project project, string wanted)
    {
        Linked[] linked;
        foreach (row; company.forgeAccounts.links(project.id)) linked ~= Linked(row["account_id"].get!long, row["repo_id"].get!string, row["name"].get!string);
        if (!linked.length) fail("P:" ~ project.slug ~ " has no linked forge repository. A manager links one under Projects → Forge repositories.");
        if (!wanted.length)
        {
            if (linked.length > 1) fail("P:" ~ project.slug ~ " links several repositories. Name one: " ~ linked.map!(r => r.name).join(", "));
            return linked[0];
        }
        import std.string : strip;

        const name = wanted.strip.toLower;
        foreach (r; linked)
            if (r.name == name || r.id == name || r.name.split("/")[1] == name) return r;
        fail("P:" ~ project.slug ~ " does not link " ~ wanted ~ ". Linked: " ~ linked.map!(r => r.name).join(", "));
    }

    private static struct Op
    {
        string op;
        StaffId staff;
        SessionId session;
        ProjectId project;
        Nullable!TicketId ticket;
        long account;
        string repository;
        Nullable!long worktree;
        Nullable!string name, branch;
        bool force, deleteBranch;
    }

    // Queue an operation for the host. The same request made again while it waits is the same operation.
    private Json queue(Op o)
    {
        auto pending = db.get("SELECT id FROM managed_worktree_ops WHERE state='pending' AND op=? AND staff_id=? AND session_id=? AND project_id=? AND repo_id=? AND worktree_id IS ? "
            ~ "AND name IS ? AND branch IS ? AND force=? AND delete_branch=?", o.op, o.staff, o.session, o.project, o.repository, o.worktree, o.name, o.branch, o.force ? 1 : 0, o.deleteBranch ? 1 : 0);
        const id = pending.found ? pending["id"].get!long
            : db.insert("INSERT INTO managed_worktree_ops (op,staff_id,session_id,project_id,ticket_id,account_id,repo_id,worktree_id,name,branch,force,delete_branch,created_at) "
                ~ "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", o.op, o.staff, o.session, o.project, o.ticket, o.account, o.repository, o.worktree, o.name, o.branch, o.force ? 1 : 0,
                o.deleteBranch ? 1 : 0, now());
        return Json(["operation": Json(id), "status": Json("pending"), "next": Json("Serve runs this shortly. Read the result with worktree_status(operation=" ~ id.to!string ~ ").")]);
    }

    // The live worktrees in a session home, whoever made them: a home is shared by the sessions a worker hands over to.
    private ManagedWorktree[] liveIn(string home)
    {
        return db.list!ManagedWorktree("SELECT * FROM managed_worktrees WHERE removed_at IS NULL").filter!(w => samePath(w.home, home)).array;
    }

    /// A caller's own live worktree in their session home, by its folder name.
    ManagedWorktree own(StaffId by, const Session s, string name)
    {
        checkWorktreeName(name);
        foreach (w; liveIn(s.home_dir.get))
            if (w.staff_id == by && samePath(w.path, buildPath(w.home, name))) return w;
        fail("You have no managed worktree named " ~ name ~ " in this session home.");
    }

    /// Ask for a worktree of a project's linked repository, in a folder of the caller's session home.
    Json create(StaffId by, SessionId session, WorktreeSource from, string name = null, string branch = null)
    {
        import std.regex : regex, replaceAll;

        return db.tx({
            const s = callerSession(by, session);
            const chosen = projectFor(by, s, from);
            const repo = repositoryFor(chosen.project, from.repository);
            const folder = checkWorktreeName(name.length ? name : repo.name.split("/")[1]);
            const handle = company.org.staff(by).handle.toLower.replaceAll(regex(`[^a-z0-9._-]+`), "-");
            const topic = checkBranch(branch.length ? branch : chosen.ticket.isNull ? handle ~ "/" ~ folder : "ticket/T-" ~ chosen.ticket.get.value.to!string);
            if (liveIn(s.home_dir.get).any!(w => samePath(w.path, buildPath(w.home, folder))))
                fail("You already have a worktree named " ~ folder ~ ". Remove it first or choose another name.");
            return queue(Op("create", by, s.id, chosen.project.id, chosen.ticket, repo.account, repo.id, Nullable!long.init, Nullable!string(folder), Nullable!string(topic)));
        });
    }

    /// Ask the host to refresh its mirror of a repository: the one a named worktree is of, or the one a project links.
    Json fetch(StaffId by, SessionId session, WorktreeSource from, string name = null)
    {
        return db.tx({
            const s = callerSession(by, session);
            if (name.length)
            {
                const w = own(by, s, name);
                return queue(Op("fetch", by, s.id, w.project_id, Nullable!TicketId.init, w.account_id, w.repo_id, Nullable!long(w.id)));
            }
            const chosen = projectFor(by, s, from);
            const repo = repositoryFor(chosen.project, from.repository);
            return queue(Op("fetch", by, s.id, chosen.project.id, Nullable!TicketId.init, repo.account, repo.id));
        });
    }

    /// Ask for one of the caller's worktrees to be removed.
    Json remove(StaffId by, SessionId session, string name, bool force = false, bool deleteBranch = false)
    {
        return db.tx({
            const s = callerSession(by, session);
            const w = own(by, s, name);
            return queue(Op("remove", by, s.id, w.project_id, w.ticket_id, w.account_id, w.repo_id, Nullable!long(w.id), Nullable!string(name), Nullable!string(w.branch), force, deleteBranch));
        });
    }

    /// A worker's live worktrees, so that people and later sessions can find the code being worked on.
    Json active(StaffId staff)
    {
        Json[] list;
        foreach (row; db.all("SELECT w.*, r.name AS repo, EXISTS (SELECT 1 FROM managed_worktree_ops o WHERE o.worktree_id=w.id AND o.op='remove' AND o.state='pending') AS removing "
            ~ "FROM managed_worktrees w LEFT JOIN forge_account_repositories r ON r.account_id=w.account_id AND r.repo_id=w.repo_id WHERE w.staff_id=? AND w.removed_at IS NULL ORDER BY w.id", staff))
        {
            list ~= Json(["name": Json(baseName(row["path"].get!string)), "repo": row["repo"].type == Json.Type.string ? row["repo"] : Json("repository " ~ row["repo_id"].get!string),
                "branch": row["branch"], "path": row["path"], "ticket": row["ticket_id"].type == Json.Type.int_ ? Json("T-" ~ row["ticket_id"].get!long.to!string) : Json(null),
                "base_ref": row["base_ref"], "base": row["base"], "session": Json("S-" ~ row["session_id"].get!long.to!string),
                "state": Json(row["removing"].get!long ? "removing" : "active"), "created_at": row["created_at"]]);
        }
        return Json(list);
    }

    // What an operation came to, for whoever asked for it or a manager.
    private Json outcome(Json row, StaffId by, string numbered)
    {
        if (row["staff_id"].get!long != by.value && !company.org.canManage(company.org.staff(by))) fail("Only the requester or a manager can read this result.");
        const state = row["state"].get!string;
        auto result = state == "ready" && numbered == "operation" ? parseJsonString(row["result"].type == Json.Type.string ? row["result"].get!string : "{}") : Json.emptyObject;
        result[numbered] = row["id"];
        result["status"] = state;
        if (state == "failed") result["error"] = row["error"];
        return result;
    }

    /// The result of a create, fetch or remove.
    Json status(long operation, StaffId by)
    {
        auto row = db.get("SELECT * FROM managed_worktree_ops WHERE id=?", operation);
        if (!row.found) fail("No such worktree operation.");
        auto result = outcome(row, by, "operation");
        result["op"] = row["op"];
        return result;
    }

    // ── a ticket's worktree, in a directory an operator approved ──

    // A destination as the caller gave it: absolute, local, and naming nothing that could step outside it.
    private static string requestedPath(string path)
    {
        import std.regex : matchFirst, regex;

        bool sound = isRooted(path) && !path.any!(c => c < 0x20);
        const root = driveName(path);
        version (Windows) sound = sound && !root.matchFirst(regex(`^[A-Za-z]:$`)).empty && path.length > 2 && (path[2] == '\\' || path[2] == '/');
        if (!sound) fail("Use an absolute local directory path.");
        version (Windows) auto parts = path[3 .. $].replace("\\", "/").split("/");
        else auto parts = path[1 .. $].split("/");
        foreach (part; parts)
        {
            bool bad = part == "." || part == ".." || part.toLower == ".git";
            version (Windows) bad = bad || part.any!(c => `:<>|"*?`.canFind(c)) || part.endsWith(" ") || part.endsWith(".") || isDeviceName(part);
            if (bad) fail("Use a directory path without traversal, Git metadata, or Windows aliases.");
        }
        return buildNormalizedPath(absolutePath(path));
    }

    private Json shown(Json row)
    {
        auto result = Json(["request": row["id"], "status": row["state"]]);
        const state = row["state"].get!string;
        if (state == "ready")
        {
            result["path"] = row["path"];
            result["branch"] = "ticket/T-" ~ row["ticket_id"].get!long.to!string;
            result["base_ref"] = row["base_ref"];
            result["base"] = row["base"];
            result["reused"] = row["reused"].get!long != 0;
        }
        else if (state == "failed") result["error"] = row["error"];
        return result;
    }

    /// Whether someone may have a ticket's worktree made: its active assignee or a manager, from their active session. Returns the ticket.
    Ticket requester(TicketId ticket, StaffId by, SessionId session)
    {
        const t = company.tickets.get(ticket);
        const staff = company.org.staff(by);
        if (t.status == TicketStatus.done || t.status == TicketStatus.cancelled) fail("The ticket is closed.");
        if (staff.status != StaffStatus.active || (t.assignee_id != Nullable!StaffId(by) && !company.org.canManage(staff))) fail("Only the active ticket assignee or a manager can request its worktree.");
        auto active = company.sessions.active(by);
        if (session ? (active.isNull || active.get.id != session) : staff.kind == StaffKind.agent) fail("Request a worktree from your active session.");
        return t;
    }

    /// Ask for a ticket's worktree at a destination. Asking again while it waits is the same request.
    Json request(TicketId ticket, StaffId by, SessionId session, string path)
    {
        const destination = requestedPath(path);
        return db.tx({
            const t = requester(ticket, by, session);
            if (t.project_id.isNull) fail("The ticket must belong to a project with a configured worktree repository.");
            if (!requestable.canFind(company.projects.get(t.project_id.get).slug)) fail("Serve has no configured worktree repository for this ticket project.");
            const Nullable!SessionId from = session ? Nullable!SessionId(session) : Nullable!SessionId.init;
            auto pending = db.get("SELECT * FROM worktree_requests WHERE company_id=? AND ticket_id=? AND project_id=? AND staff_id=? AND session_id IS ? AND requested_path=? AND state='pending'",
                db.context.id, ticket, t.project_id.get, by, from, destination);
            if (pending.found) return shown(pending);
            const id = db.insert("INSERT INTO worktree_requests (company_id,ticket_id,project_id,staff_id,session_id,requested_path,created_at) VALUES (?,?,?,?,?,?,?)",
                db.context.id, ticket, t.project_id.get, by, from, destination, now());
            return Json(["request": Json(id), "status": Json("pending")]);
        });
    }

    /// What a request came to.
    Json requested(long request, StaffId by)
    {
        auto row = db.get("SELECT * FROM worktree_requests WHERE id=? AND company_id=?", request, db.context.id);
        if (!row.found) fail("No such worktree request.");
        if (row["staff_id"].get!long != by.value && !company.org.canManage(company.org.staff(by))) fail("Only the requester or a manager can read this result.");
        return shown(row);
    }
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir;

    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.forgeaccounts : Connection, ProjectLink, Repository;
    import headcount.company.org : Hire;
    import headcount.company.projects : DefineProject;
    import headcount.company.tickets : CreateTicket;

    auto company = testCompany();
    scope (exit) company.close();
    const root = buildPath(tempDir, "headcount-worktrees-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    company.db.context = new CompanyContext(root, "main");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    company.projects.define(DefineProject(by: manu, slug: "store", name: Nullable!string("Store")));
    const role = testPosition(company, "coder", "Coder", PositionId.init, "worker");
    company.db.run("UPDATE positions SET project_id=1 WHERE id=?", role);
    const ada = company.org.hire(Hire(handle: "ada_b", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    company.forgeAccounts.stageVerified(manu, Connection(installation: "77", credentialRef: "broker:acme",
        repositories: [Repository("acme/app", "501", "main"), Repository("acme/web", "502", "main")]), "9001");
    auto trees = company.worktrees;

    assert(collectExceptionMsg(checkWorktreeName("a/b")).length && collectExceptionMsg(checkWorktreeName("NUL.txt")).length && collectExceptionMsg(checkWorktreeName("node_modules")).length
        && checkWorktreeName("app-2") == "app-2");
    assert(collectExceptionMsg(checkBranch("a..b")) == "Use a valid Git branch name." && collectExceptionMsg(checkBranch("x.lock")).length && checkBranch("ticket/T-4") == "ticket/T-4");

    // A managed worktree needs the caller's own live session with a home.
    assert(collectExceptionMsg(trees.create(ada, SessionId.init, WorktreeSource())) == "Managed worktrees live in a session home. Call this from your active session.");
    const home = buildPath(root, "homes", "S-1");
    mkdirRecurse(home);
    const session = SessionId(company.db.insert("INSERT INTO sessions (staff_id,position_id,status,home_dir,created_at,updated_at) VALUES (?,?,'running',?,?,?)", ada, role, home, now(), now()));
    assert(collectExceptionMsg(trees.create(ada, session, WorktreeSource())) == "P:store has no linked forge repository. A manager links one under Projects → Forge repositories.");
    company.forgeAccounts.link(manu, ProjectLink("store", 1, "501", Nullable!string("main")));
    company.forgeAccounts.link(manu, ProjectLink("store", 1, "502", Nullable!string("main")));
    assert(collectExceptionMsg(trees.create(ada, session, WorktreeSource())) == "P:store links several repositories. Name one: acme/app, acme/web");
    assert(collectExceptionMsg(trees.create(ada, session, WorktreeSource(repository: "nope"))) == "P:store does not link nope. Linked: acme/app, acme/web");

    // It is queued under a folder and a branch named after the repository and the worker; asked again, it is the same operation.
    auto made = trees.create(ada, session, WorktreeSource(repository: "App"));
    assert(made["operation"] == 1 && made["status"] == "pending" && made["next"] == "Serve runs this shortly. Read the result with worktree_status(operation=1).");
    assert(trees.create(ada, session, WorktreeSource(repository: "acme/app"))["operation"] == 1);
    auto op = company.db.get("SELECT * FROM managed_worktree_ops WHERE id=1");
    assert(op["name"] == "app" && op["branch"] == "ada_b/app" && op["repo_id"] == "501" && op["ticket_id"].type == Json.Type.null_);
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Vacuum", assignee: "ada_b", project: "store"));
    assert(trees.create(ada, session, WorktreeSource(repository: "web", ticket: Nullable!TicketId(ticket)), "web2")["operation"] == 2);
    assert(company.db.get("SELECT branch FROM managed_worktree_ops WHERE id=2")["branch"] == "ticket/T-1");
    assert(trees.status(1, ada)["status"] == "pending" && trees.status(1, ada)["op"] == "create" && collectExceptionMsg(trees.status(9, ada)) == "No such worktree operation.");

    // The repositories of a session are those of its role's project and of its tickets'.
    import std.algorithm : sort;
    assert(trees.repositories(company.sessions.get(session)).sort.release == ["501", "502"]);
    company.db.run("UPDATE projects SET status='complete' WHERE id=1");
    assert(!trees.repositories(company.sessions.get(session)).length);
    company.db.run("UPDATE projects SET status='active' WHERE id=1");

    // Once the host has made it, it is the caller's to fetch, list and remove by name.
    company.db.run("UPDATE managed_worktree_ops SET state='ready', result=? WHERE id=1", `{"path":"x","branch":"ada_b/app"}`);
    assert(trees.status(1, manu)["path"] == "x" && trees.status(1, manu)["status"] == "ready");
    company.db.run("INSERT INTO managed_worktrees (staff_id,session_id,project_id,account_id,repo_id,home,path,branch,base_ref,base,created_at) VALUES (?,?,1,1,'501',?,?,'ada_b/app','main','abc',?)",
        ada, session, home, buildPath(home, "app"), now());
    assert(collectExceptionMsg(trees.create(ada, session, WorktreeSource(repository: "app"))) == "You already have a worktree named app. Remove it first or choose another name.");
    assert(collectExceptionMsg(trees.remove(ada, session, "other")) == "You have no managed worktree named other in this session home.");
    assert(trees.fetch(ada, session, WorktreeSource(), "app")["operation"] == 3 && company.db.get("SELECT worktree_id FROM managed_worktree_ops WHERE id=3")["worktree_id"] == 1);
    auto listed = trees.active(ada);
    assert(listed.length == 1 && listed[0]["name"] == "app" && listed[0]["repo"] == "acme/app" && listed[0]["state"] == "active" && listed[0]["session"] == "S-1");
    assert(trees.remove(ada, session, "app", true)["operation"] == 4 && trees.active(ada)[0]["state"] == "removing");

    // A ticket's worktree is requested at an absolute destination, in a project an operator configured.
    version (Windows) enum dest = `D:\work\T-1`;
    else enum dest = "/work/T-1";
    assert(collectExceptionMsg(trees.request(ticket, ada, session, "relative/path")) == "Use an absolute local directory path.");
    assert(collectExceptionMsg(trees.request(ticket, ada, session, dest ~ "/.git")) == "Use a directory path without traversal, Git metadata, or Windows aliases.");
    assert(collectExceptionMsg(trees.request(ticket, ada, session, dest)) == "Serve has no configured worktree repository for this ticket project.");
    trees.requestable = ["store"];
    assert(collectExceptionMsg(trees.request(ticket, ada, SessionId.init, dest)) == "Request a worktree from your active session.");
    auto asked = trees.request(ticket, ada, session, dest);
    assert(asked["request"] == 1 && asked["status"] == "pending" && trees.request(ticket, ada, session, dest)["request"] == 1);
    company.db.run("UPDATE worktree_requests SET state='ready', path=?, base_ref='refs/heads/main', base='abc', reused=1 WHERE id=1", dest);
    auto got = trees.requested(1, ada);
    assert(got["status"] == "ready" && got["branch"] == "ticket/T-1" && got["reused"] == true && collectExceptionMsg(trees.requested(2, ada)) == "No such worktree request.");
}

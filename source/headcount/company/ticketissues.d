/**
 * The issue on a forge that a ticket answers.
 *
 * A ticket may point at one issue of a repository its project links, and an issue belongs to one ticket at
 * most. The pointer is the company's own record and never waits on the forge. From it the host does two
 * things when it can: it tells the ticket's assignee of new comments on the issue, and it keeps the issue's
 * status label in step with the ticket, closing the issue when the ticket is done. What is still to be put
 * right on the forge is found here, and what came of trying is kept here.
 */
module headcount.company.ticketissues;

import std.algorithm : map;
import std.array : array;
import std.conv : to;
import std.string : strip, toLower;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.company : Company;
import headcount.company.types;
import headcount.db : DB, found, now;

/// How long after a failure the forge is tried again, in milliseconds.
enum SYNC_RETRY = 60_000;

/// The label an issue wears for a ticket's status; none for a status that has no label.
string statusLabel(TicketStatus status)
{
    switch (status)
    {
    case TicketStatus.inProgress:
        return "status:in-progress";
    case TicketStatus.blocked:
        return "status:blocked";
    case TicketStatus.review:
        return "status:in-review";
    default:
        return null;
    }
}

/// The issue a ticket points at.
struct TicketIssue
{
    string repository; /// its repository's number on the forge
    long number;
    string url;
}

/// The link of an open ticket whose project still links the issue's repository: new comments on the issue are for its ticket.
struct ObservedIssue
{
    long id;
    TicketId ticket;
    ProjectId project;
    string repository;
    long number;
    string linkedAt;
    Nullable!StaffId recipient; /// the ticket's assignee, or else its owner
}

/// How a project links a repository, as it stood when looked at.
struct IssueBinding
{
    ProjectId project;
    string repository, name;
    long account, generation, revision;
    bool writable; /// the project links it for reading and writing
}

/// A link whose issue does not yet show the ticket's status.
struct StaleIssue
{
    long id;
    TicketId ticket;
    TicketStatus status;
    ProjectId project;
    string repository;
    long number;
    string url;
    string failure; /// what was last reported of it, so that the same failure is reported once
    Nullable!IssueBinding binding; /// null when the project no longer links the repository
}

final class TicketIssues
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    private enum BINDINGS = "SELECT p.project_id, p.repo_id, r.name, p.account_id, a.generation, coalesce(v.revision,0) revision, p.access "
        ~ "FROM forge_project_repositories p JOIN forge_account_repositories r USING (account_id, repo_id) JOIN forge_accounts a ON a.id=p.account_id "
        ~ "JOIN projects j ON j.id=p.project_id LEFT JOIN forge_project_revisions v ON v.project_id=p.project_id WHERE j.status='active'";

    private static Nullable!IssueBinding binding(Json row)
    {
        if (!row.found) return Nullable!IssueBinding.init;
        return Nullable!IssueBinding(IssueBinding(ProjectId(row["project_id"].get!long), row["repo_id"].get!string, row["name"].get!string, row["account_id"].get!long,
            row["generation"].get!long, row["revision"].get!long, row["access"] == Json("read_write")));
    }

    /// How a project links a repository now; null when it does not.
    Nullable!IssueBinding binding(ProjectId project, string repository)
    {
        return binding(db.get(BINDINGS ~ " AND p.project_id=? AND p.repo_id=?", project, repository));
    }

    /// The issue a ticket points at; null when it points at none.
    Nullable!TicketIssue of(TicketId ticket)
    {
        auto row = db.get("SELECT repo_id, issue_number, issue_url FROM ticket_forge_issues WHERE ticket_id=?", ticket);
        return row.found ? Nullable!TicketIssue(TicketIssue(row["repo_id"].get!string, row["issue_number"].get!long, row["issue_url"].get!string)) : Nullable!TicketIssue.init;
    }

    /**
     * Point a ticket at an issue, or with an empty link at none. The issue must be in a repository the
     * ticket's project links and the caller can reach. Returns what changed, in words; null when nothing did.
     * Called inside the ticket's transaction.
     */
    string link(TicketId ticket, StaffId by, SessionId session, string value)
    {
        const current = of(ticket);
        if (!value.strip.length)
        {
            if (current.isNull) return null;
            db.run("DELETE FROM ticket_forge_issues WHERE ticket_id=?", ticket);
            return "GitHub issue link cleared";
        }
        string name, url;
        long number;
        foreach (forge; company.forges)
        {
            auto named = forge.issue(value.strip);
            if (named.isNull) continue;
            name = named.get.repository.toLower;
            number = named.get.number;
            const project = company.tickets.get(ticket).project_id;
            auto bound = project.isNull ? Nullable!IssueBinding.init : binding(db.get(BINDINGS ~ " AND p.project_id=? AND lower(r.name)=?", project.get, name));
            if (bound.isNull || !company.forgeFeed.holdsRoleIn(by, session, bound.get.project))
                fail("The GitHub issue must belong to a repository linked to this active ticket project that you can access.");
            const b = bound.get;
            if (!current.isNull && current.get.repository == b.repository && current.get.number == number) return null;
            if (db.get("SELECT 1 FROM ticket_forge_issues WHERE repo_id=? AND issue_number=?", b.repository, number).found)
                fail("A ticket already links this GitHub issue. Clear that link before moving it.");
            if (!current.isNull) db.run("DELETE FROM ticket_forge_issues WHERE ticket_id=?", ticket);
            url = forge.issueLink(b.name, number);
            db.run("INSERT INTO ticket_forge_issues (ticket_id,repo_id,issue_number,issue_url,linked_at) VALUES (?,?,?,?,?)", ticket, b.repository, number, url, now());
            // The comments on it are read soon, not when the repository is next due.
            db.run("UPDATE forge_ticket_issue_repos SET due_at=0 WHERE project_id=? AND repo_id=?", b.project, b.repository);
            return "GitHub issue linked " ~ url;
        }
        fail("Give a GitHub issue URL such as https://github.com/owner/repo/issues/12.");
    }

    /// Refuse to move a ticket to a project that does not link the repository of the issue it points at.
    void checkProject(TicketId ticket, ProjectId project)
    {
        const issue = of(ticket);
        if (!issue.isNull && binding(project, issue.get.repository).isNull) fail("Clear the GitHub issue link or choose a repository linked to the new ticket project.");
    }

    private ObservedIssue[] observedWhere(Args...)(string more, Args args)
    {
        return db.all("SELECT i.id, i.ticket_id, t.project_id, i.repo_id, i.issue_number, i.linked_at, coalesce(t.assignee_id,t.owner_id) recipient "
            ~ "FROM ticket_forge_issues i JOIN tickets t ON t.id=i.ticket_id JOIN projects j ON j.id=t.project_id "
            ~ "JOIN forge_project_repositories p ON p.project_id=t.project_id AND p.repo_id=i.repo_id "
            ~ "WHERE t.status NOT IN ('done','cancelled') AND j.status='active' " ~ more ~ " ORDER BY i.id", args).map!((r) {
            ObservedIssue o = {id: r["id"].get!long, ticket: TicketId(r["ticket_id"].get!long), project: ProjectId(r["project_id"].get!long), repository: r["repo_id"].get!string,
                number: r["issue_number"].get!long, linkedAt: r["linked_at"].get!string};
            if (r["recipient"].type == Json.Type.int_) o.recipient = StaffId(r["recipient"].get!long);
            return o;
        }).array;
    }

    /// Every link whose issue is watched for new comments.
    ObservedIssue[] observed() => observedWhere("");

    /// Those of one repository as one project links it.
    ObservedIssue[] observed(string repository, ProjectId project) => observedWhere("AND i.repo_id=? AND t.project_id=?", repository, project);

    // ── keeping the issue in step with the ticket ──

    /// The links whose issue is due to be brought in step, a few at a time. `at` is the time in milliseconds.
    StaleIssue[] stale(long at, size_t most = 4)
    {
        return db.all("SELECT i.*, t.status, t.project_id FROM ticket_forge_issues i JOIN tickets t ON t.id=i.ticket_id "
            ~ "WHERE i.synced_status IS NOT t.status AND i.due_at<=? ORDER BY i.due_at, i.id LIMIT ?", at, most).map!((r) {
            StaleIssue s = {id: r["id"].get!long, ticket: TicketId(r["ticket_id"].get!long), status: cast(TicketStatus) r["status"].get!string, repository: r["repo_id"].get!string,
                number: r["issue_number"].get!long, url: r["issue_url"].get!string, failure: r["failure_key"].type == Json.Type.string ? r["failure_key"].get!string : null};
            if (r["project_id"].type == Json.Type.int_)
            {
                s.project = ProjectId(r["project_id"].get!long);
                s.binding = binding(s.project, s.repository);
            }
            return s;
        }).array;
    }

    /// Whether a link still stands as it stood when found stale: the same ticket, in the same status and project.
    bool same(const StaleIssue s)
    {
        return db.get("SELECT 1 FROM ticket_forge_issues i JOIN tickets t ON t.id=i.ticket_id WHERE i.id=? AND t.status=? AND t.project_id=?", s.id, cast(string) s.status, s.project).found;
    }

    /// Whether the issue may still be changed on the grounds it was found stale on: the link and the way to the forge are as they were, and writing is allowed.
    bool eligible(const StaleIssue s)
    {
        if (s.binding.isNull || !same(s)) return false;
        const was = s.binding.get, current = binding(s.project, s.repository);
        return !current.isNull && current.get.account == was.account && current.get.generation == was.generation && current.get.revision == was.revision && current.get.writable
            && db.get("SELECT 1 FROM forge_accounts WHERE id=? AND access='read_write' AND state<>'disconnected' AND credential_ref IS NOT NULL", current.get.account).found;
    }

    /// The issue now shows the ticket's status.
    void synced(const StaleIssue s)
    {
        if (eligible(s)) db.run("UPDATE ticket_forge_issues SET synced_status=?, due_at=0, failure_key=NULL WHERE id=?", cast(string) s.status, s.id);
    }

    /// The issue could not be brought in step. The ticket is told once of each kind of failure, and the forge is tried again at `due`.
    void failed(const StaleIssue s, string message, long due)
    {
        import headcount.company.events : Emit;

        if (!same(s)) return;
        const fence = s.binding.isNull ? "unbound" : s.binding.get.account.to!string ~ "/" ~ s.binding.get.generation.to!string ~ "/" ~ s.binding.get.revision.to!string;
        const key = fence ~ "/" ~ message;
        db.tx({
            if (s.failure != key)
                company.events.emit(Emit(type: "forge.issue.sync_failed", entity: company.refer(s.ticket), project_id: Nullable!ProjectId(s.project), explicitOnly: true,
                    summary: "T-" ~ s.ticket.to!string ~ ": " ~ message, payload: Json(["url": Json(s.url)])));
            db.run("UPDATE ticket_forge_issues SET due_at=?, failure_key=? WHERE id=?", due, key, s.id);
        });
    }
}

unittest
{
    import std.algorithm : canFind;
    import std.exception : collectExceptionMsg;
    import std.file : exists, rmdirRecurse, tempDir;
    import std.path : buildPath;

    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.forgeaccounts : Connection, ForgeAccess, Linked = Repository, ProjectLink, TokenOwner;
    import headcount.company.org : Hire;
    import headcount.company.projects : DefineProject;
    import headcount.company.tickets : CreateTicket, TicketPatch;
    import headcount.forge.tokens : newTokenRef, TokenStore;

    auto company = testCompany();
    scope (exit) company.close();
    const root = buildPath(tempDir, "headcount-ticketissues-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    company.db.context = new CompanyContext(root, "main");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    company.projects.define(DefineProject(by: manu, slug: "store", name: Nullable!string("Store")));
    company.projects.define(DefineProject(by: manu, slug: "other", name: Nullable!string("Other")));
    const role = testPosition(company, "coder", "Coder", PositionId.init, "worker");
    company.db.run("UPDATE positions SET project_id=1 WHERE id=?", role);
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const kept = newTokenRef();
    company.forgeAccounts.tokens = new TokenStore(buildPath(root, "github-credentials"));
    company.forgeAccounts.tokens.put(company.context.id, kept, "ghp_kept");
    company.forgeAccounts.connectToken(manu, Connection(installation: "user:42", credentialRef: kept, repositories: [Linked("acme/app", "501", "main")]), TokenOwner("42", "octo"));
    company.forgeAccounts.link(manu, ProjectLink("store", 1, "501", Nullable!string("main")));
    auto issues = company.ticketIssues;

    // A ticket made with a link points at the issue, by the repository's own name however it was written.
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Fix the till", assignee: "ada", project: "store", issue_url: "https://github.com/Acme/App/issues/12/"));
    assert(issues.of(ticket).get == TicketIssue("501", 12, "https://github.com/acme/app/issues/12"));
    assert(company.tickets.render(ticket).canFind("GitHub issue: https://github.com/acme/app/issues/12"));

    // An issue answers one ticket, in a repository the ticket's project links; and only those on the ticket may change the link.
    const second = company.tickets.create(CreateTicket(by: manu, title: "Fix the shelf", assignee: "ada", project: "store"));
    TicketPatch to(string url) => TicketPatch(issue_url: Nullable!string(url));
    assert(collectExceptionMsg(company.tickets.update(second, ada, to("https://github.com/acme/app/issues/12"))) == "A ticket already links this GitHub issue. Clear that link before moving it.");
    assert(collectExceptionMsg(company.tickets.update(second, ada, to("https://github.com/acme/none/issues/1")))
        == "The GitHub issue must belong to a repository linked to this active ticket project that you can access.");
    assert(collectExceptionMsg(company.tickets.update(second, ada, to("https://example.com/x"))) == "Give a GitHub issue URL such as https://github.com/owner/repo/issues/12.");
    const bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    assert(collectExceptionMsg(company.tickets.update(second, bob, to("https://github.com/acme/app/issues/13"))) == "Only the ticket assignee, owner or a manager may edit its GitHub issue link.");
    assert(company.tickets.update(second, ada, to("https://github.com/acme/app/issues/13")).canFind("GitHub issue linked https://github.com/acme/app/issues/13"));
    assert(company.tickets.update(second, ada, to("https://github.com/acme/app/issues/13")) != "" && issues.of(second).get.number == 13);
    assert(collectExceptionMsg(company.tickets.update(second, manu, TicketPatch(project: Nullable!string("other")))) == "Clear the GitHub issue link or choose a repository linked to the new ticket project.");
    assert(company.tickets.update(second, ada, to("")).canFind("GitHub issue link cleared") && issues.of(second).isNull);

    // New comments on a linked issue are for the ticket's assignee, while the ticket is open.
    auto watched = issues.observed();
    assert(watched.length == 1 && watched[0].ticket == ticket && watched[0].number == 12 && watched[0].recipient.get == ada && issues.observed("501", ProjectId(1)) == watched);

    // A link is stale until its issue shows the ticket's status; a failure is told once and tried again later.
    auto stale = issues.stale(0);
    assert(stale.length == 1 && stale[0].status == TicketStatus.open && statusLabel(stale[0].status) is null && stale[0].binding.get.writable);
    // Nothing on the forge is changed through an account that was not opened to writing.
    assert(!issues.eligible(stale[0]));
    company.forgeAccounts.setAccess(manu, 1, company.forgeAccounts.generation(1), ForgeAccess.readWrite);
    stale = issues.stale(0);
    assert(issues.eligible(stale[0]));
    issues.failed(stale[0], "GitHub issue sync could not finish. Serve will retry.", 5000);
    issues.failed(issues.stale(5000)[0], "GitHub issue sync could not finish. Serve will retry.", 9000);
    assert(company.db.all("SELECT 1 FROM events WHERE type='forge.issue.sync_failed'").length == 1 && !issues.stale(8999).length);
    issues.synced(issues.stale(9000)[0]);
    assert(!issues.stale(long.max).length);
    company.db.run("UPDATE tickets SET status='in_progress' WHERE id=?", ticket);
    stale = issues.stale(0);
    assert(stale.length == 1 && statusLabel(stale[0].status) == "status:in-progress");
    company.db.run("UPDATE forge_accounts SET generation=generation+1");
    assert(!issues.eligible(stale[0]));
}

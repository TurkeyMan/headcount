/// Tools for the checkouts the host makes for workers, and for the writes it makes to a forge on their behalf.
module headcount.tools.pulls;

import std.conv : to;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.company.landings : LandingTuple;
import headcount.company.forgewrites : CloseReason, IssueChange, Merge, MergeMethod, NewPull, PullChange, PullComment, Side;
import headcount.company.types;
import headcount.company.worktrees : WorktreeSource;
import headcount.tools : Caller, doc, optional, RefArg, tool;
import headcount.tools.forge : refuse;

alias thisModule = headcount.tools.pulls;

// The fault in a text longer than its argument allows, counted in UTF-16 units as the schema counts them.
private string[] longer(string name, string value, size_t most, size_t least = 0)
{
    import std.range : walkLength;
    import std.utf : byWchar;

    const n = value.byWchar.walkLength;
    if (n < least) return [name ~ ": Too small: expected string to have >=" ~ least.to!string ~ " characters"];
    if (n > most) return [name ~ ": Too big: expected string to have <=" ~ most.to!string ~ " characters"];
    return null;
}

private string[] longer(string name, Nullable!string value, size_t most, size_t least = 0) => value.isNull ? null : longer(name, value.get, most, least);

private string[] positive(string name, Nullable!long value) => !value.isNull && value.get <= 0 ? [name ~ ": Too small: expected number to be >0"] : null;

private Nullable!TicketId ticketOf(Nullable!RefArg ticket) => ticket.isNull ? Nullable!TicketId.init : Nullable!TicketId(TicketId(ticket.get.id));

// ── worktrees ──

struct WorktreeRequest
{
    @doc("T-12") RefArg ticket;
    @doc("Absolute destination directory") string path;
}

@tool("worktree_request", "Ask Serve to create this ticket’s Git worktree in a project destination within an existing write grant. Use the returned request number with worktree_status. An exact retry preserves a matching checkout and local changes. On Windows, Confined can edit checkout files, but Git add and commit hit the protected index.lock. Git publication is verified under Full access.", false, true)
Json worktreeRequest(ref Caller c, WorktreeRequest a)
{
    refuse("worktree_request", longer("path", a.path, 1024, 1));
    return c.company.worktrees.request(TicketId(a.ticket.id), c.staff, c.session, a.path);
}

struct WorktreeStatus
{
    @doc("Number returned by worktree_request") Nullable!long request;
    @doc("Number returned by worktree_create, worktree_fetch or worktree_remove") Nullable!long operation;
}

@tool("worktree_status", "Read a worktree_request result (request) or a worktree_create, worktree_fetch or worktree_remove result (operation). When ready, a create returns the path, branch, repository and pinned base commit.", false, true)
Json worktreeStatus(ref Caller c, WorktreeStatus a)
{
    refuse("worktree_status", positive("request", a.request) ~ positive("operation", a.operation));
    if (a.request.isNull == a.operation.isNull) fail("Give either request or operation.");
    return a.request.isNull ? c.company.worktrees.status(a.operation.get, c.staff) : c.company.worktrees.requested(a.request.get, c.staff);
}

private enum PROJECT = "P:slug. Default: the ticket's project, else your role's project";
private enum REPO = "owner/name of a repository linked to the project. Default: its only linked repository";
private enum TICKET = "An open ticket assigned to you. Default: your session's ticket";

struct WorktreeCreate
{
    @doc(PROJECT) Nullable!string project;
    @doc(REPO) Nullable!string repo;
    @doc(TICKET) Nullable!RefArg ticket;
    @doc("Folder name in your session home. Default: the repository name") Nullable!string name;
    @doc("Topic branch. Default: ticket/T-n for a ticket, else <handle>/<name>. An existing branch is checked out as it is") Nullable!string branch;
}

@tool("worktree_create", "Create a Git worktree of a project's linked repository in a folder of your session home, from Serve's mirror of it. Serve fetches the base first, so you need no GitHub credentials. Returns an operation number; worktree_status(operation) then gives the path, branch, repository and pinned base commit. Commit with Full access; on Windows, Confined Git writes are denied.", false, true)
Json worktreeCreate(ref Caller c, WorktreeCreate a)
{
    refuse("worktree_create", longer("project", a.project, 80) ~ longer("repo", a.repo, 200) ~ longer("name", a.name, 64) ~ longer("branch", a.branch, 200));
    return c.company.worktrees.create(c.staff, c.session, WorktreeSource(a.project.get(null), a.repo.get(null), ticketOf(a.ticket)), a.name.get(null), a.branch.get(null));
}

struct WorktreeFetch
{
    @doc(PROJECT) Nullable!string project;
    @doc(REPO) Nullable!string repo;
    @doc(TICKET) Nullable!RefArg ticket;
    @doc("One of your managed worktrees") Nullable!string name;
}

@tool("worktree_fetch", "Refresh origin/* in Serve's mirror of a linked repository, so your worktrees can rebase and diff against current GitHub branches. Name one of your worktrees, or the repository as for worktree_create. Returns an operation number for worktree_status.", false, true)
Json worktreeFetch(ref Caller c, WorktreeFetch a)
{
    refuse("worktree_fetch", longer("project", a.project, 80) ~ longer("repo", a.repo, 200) ~ longer("name", a.name, 64));
    return c.company.worktrees.fetch(c.staff, c.session, WorktreeSource(a.project.get(null), a.repo.get(null), ticketOf(a.ticket)), a.name.get(null));
}

struct WorktreeRemove
{
    @doc("The worktree folder name") string name;
    @doc("Discard uncommitted and untracked changes") Nullable!bool force;
    @doc("Also delete its local branch from the mirror") Nullable!bool delete_branch;
}

@tool("worktree_remove", "Remove one of your managed worktrees from your session home. Links inside it, such as a node_modules junction, are unlinked first and never followed. Refuses uncommitted or untracked changes unless force is true. Returns an operation number for worktree_status.", false, true)
Json worktreeRemove(ref Caller c, WorktreeRemove a)
{
    refuse("worktree_remove", longer("name", a.name, 64));
    return c.company.worktrees.remove(c.staff, c.session, a.name, a.force.get(false), a.delete_branch.get(false));
}

struct WorktreePush
{
    @doc("Your managed worktree folder name") string name;
    @doc("Replace the GitHub branch (e.g. after a rebase), only if it still matches what Serve last fetched") Nullable!bool force_with_lease;
}

@tool("worktree_push", "Push the topic branch checked out in one of your managed worktrees to GitHub, under the same name, through the company forge account; you need no GitHub credentials. Needs a forge account a human manager opted into read and write. Never pushes a base branch, a detached HEAD or another worker's branch. A plain push must fast-forward the branch on GitHub. Returns an operation number for forge_op_status.", false, true)
Json worktreePush(ref Caller c, WorktreePush a)
{
    refuse("worktree_push", longer("name", a.name, 64));
    return c.company.forgeWrites.push(c.staff, c.session, a.name, a.force_with_lease.get(false));
}

// ── pull requests ──

private enum PR = "GitHub PR URL in a repository linked to a project you work on";

struct PrCreate
{
    @doc("The managed worktree you pushed with worktree_push") string name;
    string title;
    Nullable!string body_;
    @doc("Default true") Nullable!bool draft;
    @doc("An open ticket assigned to you to link the PR to. Default: the worktree's ticket") Nullable!RefArg ticket;
}

@tool("pr_create", "Open a GitHub pull request for the branch you last pushed from a managed worktree, against the project's base branch. A draft by default. Linked to the worktree's ticket, or to the ticket you name. Returns an operation number for forge_op_status, which then gives the PR URL.", false, true)
Json prCreate(ref Caller c, PrCreate a)
{
    refuse("pr_create", longer("name", a.name, 64) ~ longer("title", a.title, 256) ~ longer("body", a.body_, 60_000));
    return c.company.forgeWrites.open(c.staff, c.session, NewPull(a.name, a.title, a.body_.get(""), a.draft.get(true), ticketOf(a.ticket)));
}

struct PrUpdate
{
    @doc(PR) string pr;
    Nullable!string title, body_;
    @doc("true: return to draft; false: mark ready for review") Nullable!bool draft;
}

@tool("pr_update", "Change a GitHub pull request's title, body or draft state through the company forge account. You may return a PR to draft at any time to amend it, and mark it ready yourself (for example a trivial text change); when the project's CI gate is on, ready needs every required check passing on the exact current head. Signed-off PRs are marked ready automatically. Author, linked ticket assignee or owner, or a manager. Returns an operation number for forge_op_status.", false, true)
Json prUpdate(ref Caller c, PrUpdate a)
{
    refuse("pr_update", longer("pr", a.pr, 300) ~ longer("title", a.title, 256) ~ longer("body", a.body_, 60_000));
    return c.company.forgeWrites.change(c.staff, c.session, PullChange(a.pr, a.title, a.body_, a.draft));
}

struct PrClose
{
    @doc(PR) string pr;
}

@tool("pr_close", "Close a GitHub pull request without merging through the company forge account. Author, linked ticket assignee or owner, or a manager, with write access to the linked repository. Keeps the branch and ticket. Returns an operation number for forge_op_status.", false, true)
Json prClose(ref Caller c, PrClose a)
{
    refuse("pr_close", longer("pr", a.pr, 300));
    return c.company.forgeWrites.close(c.staff, c.session, a.pr);
}

struct PrComment
{
    @doc(PR) string pr;
    string body_;
    @doc("File path relative to the repository root, for an inline comment") Nullable!string path;
    @doc("Line in the file on the PR head (side RIGHT) or base (side LEFT)") Nullable!long line;
    @doc("First line of a multi-line inline comment") Nullable!long start_line;
    @doc("RIGHT (default): the new version; LEFT: the old one") Nullable!Side side;
    @doc("Inline comment_id to reply to") Nullable!long in_reply_to;
}

@tool("pr_comment", "Post on a GitHub pull request through the company forge account: a conversation comment (body only), an inline comment on a file line of the PR's current head (path and line; start_line for a range), or a reply to an inline comment (in_reply_to, a comment_id from pr_comments). Your own posts never notify you. Returns an operation number for forge_op_status.", false, true)
Json prComment(ref Caller c, PrComment a)
{
    refuse("pr_comment", longer("pr", a.pr, 300) ~ longer("body", a.body_, 60_000) ~ longer("path", a.path, 1024) ~ positive("line", a.line) ~ positive("start_line", a.start_line)
        ~ positive("in_reply_to", a.in_reply_to));
    return c.company.forgeWrites.comment(c.staff, c.session, PullComment(a.pr, a.body_, a.path, a.line, a.start_line, a.side, a.in_reply_to));
}

struct PrThreadResolve
{
    @doc(PR) string pr;
    @doc("Review thread node_id from pr_comments") string thread;
    @doc("Default true; false reopens the thread") Nullable!bool resolved;
}

@tool("pr_thread_resolve", "Resolve, or with resolved=false reopen, a review thread on a GitHub pull request through the company forge account. Use the thread node_id that pr_comments lists. Returns an operation number for forge_op_status.", false, true)
Json prThreadResolve(ref Caller c, PrThreadResolve a)
{
    refuse("pr_thread_resolve", longer("pr", a.pr, 300) ~ longer("thread", a.thread, 200));
    return c.company.forgeWrites.resolve(c.staff, c.session, a.pr, a.thread, a.resolved.get(true));
}

struct PrMerge
{
    @doc("GitHub PR URL. Default: the one PR the ticket links") Nullable!string pr;
    @doc("Ticket that links the PR; the merge is recorded on it") Nullable!RefArg ticket;
    @doc("Default merge") Nullable!MergeMethod method;
    @doc("Delete the PR's branch after the merge; base branches are never deleted") Nullable!bool delete_branch;
    @doc("Full SHA the head must still be, for example the signed-off head") Nullable!string head;
}

@tool("pr_merge", "Merge a GitHub pull request through the company forge account. Managers only. Serve merges only an open PR marked ready for review, and, when the project's CI gate is on, only after every required check passed on its current head; GitHub merges exactly that head, so a later push is never merged unchecked. Serve then advances its repository mirror. Returns an operation number for forge_op_status.", false, true)
Json prMerge(ref Caller c, PrMerge a)
{
    refuse("pr_merge", longer("pr", a.pr, 300) ~ longer("head", a.head, 40));
    return c.company.forgeWrites.merge(c.staff, c.session, Merge(a.pr, ticketOf(a.ticket), a.method.get(MergeMethod.merge), a.delete_branch.get(false), a.head));
}

// ── issues ──

private enum ISSUE = "GitHub issue URL on a repository linked to a project you can access";

struct ForgeIssueComment
{
    @doc(ISSUE) string issue;
    string body_;
}

@tool("forge_issue_comment", "Post a comment on a GitHub issue through a read-write company forge account. Serve suppresses notifications for its own comment. Returns an operation number for forge_op_status.", false, true)
Json forgeIssueComment(ref Caller c, ForgeIssueComment a)
{
    refuse("forge_issue_comment", longer("issue", a.issue, 280, 1) ~ longer("body", a.body_, 60_000, 1));
    return c.company.forgeWrites.issue(c.staff, c.session, IssueChange(a.issue, Nullable!string(a.body_)), false);
}

struct ForgeIssueClose
{
    @doc(ISSUE) string issue;
    @doc("Close reason. Defaults to completed") Nullable!CloseReason reason;
    @doc("Set true to reopen the issue") Nullable!bool reopen;
    @doc("Comment to post after GitHub confirms the state") Nullable!string body_;
}

@tool("forge_issue_close", "Close or reopen a GitHub issue through a read-write company forge account. Optionally post a comment with the state change. Returns an operation number for forge_op_status.", false, true)
Json forgeIssueClose(ref Caller c, ForgeIssueClose a)
{
    refuse("forge_issue_close", longer("issue", a.issue, 280, 1) ~ longer("body", a.body_, 60_000, 1));
    return c.company.forgeWrites.issue(c.staff, c.session, IssueChange(a.issue, a.body_, a.reopen.get(false), a.reason), true);
}

struct ForgeOpStatus
{
    long operation;
}

@tool("forge_op_status", "Read the result of a queued forge write. Pending operations usually finish within seconds.", false, true)
Json forgeOpStatus(ref Caller c, ForgeOpStatus a)
{
    refuse("forge_op_status", positive("operation", Nullable!long(a.operation)));
    return c.company.forgeWrites.status(a.operation, c.staff);
}

// ── landings ──

private enum COMMIT = "Full reviewed commit ID from the configured source", BASE = "Full reviewed base commit ID", TREE = "Full reviewed resulting tree ID";

// The faults in the three object IDs a landing is bound to.
private string[] objectFaults(string commit, string base, string tree)
{
    import std.algorithm : all;
    import std.ascii : isDigit;

    string[] issues;
    static foreach (name; ["commit", "base", "tree"])
        if (mixin(name).length != 40 || !mixin(name).all!(c => isDigit(c) || (c >= 'a' && c <= 'f'))) issues ~= name ~ ": Invalid string: must match pattern /^[0-9a-f]{40}$/";
    return issues;
}

struct LandReview
{
    @doc("Reviewer-owned check ID") RefArg review_item;
    @doc("Exact round number from the review request") long round;
    @doc(COMMIT) string commit;
    @doc(BASE) string base;
    @doc(TREE) string tree;
}

@tool("land_review", "Record a PASS for an exact reviewed master landing, bound to its head, base and tree. Only the active assigned reviewer can record it using the round number in the review request. Marks the review check done.")
Json landReview(ref Caller c, LandReview a)
{
    refuse("land_review", positive("round", Nullable!long(a.round)) ~ objectFaults(a.commit, a.base, a.tree));
    return c.company.landings.approve(c.staff, ItemId(a.review_item.id), a.round, LandingTuple(a.commit, a.base, a.tree));
}

struct LandRequest
{
    @doc("Reviewer-owned check ID, e.g. 601") RefArg review_item;
    @doc("Assertion ID returned by land_assert_rebase for this exact tuple") Nullable!long rebase_assertion;
    @doc(COMMIT) string commit;
    @doc(BASE) string base;
    @doc(TREE) string tree;
}

@tool("land_request", `In legacy host landing mode only, queue a reviewed head as manager using its exact land_review tuple. In GitHub follower mode, merge the reviewed PR on GitHub. The host checks a clean merge into current master and publishes that commit. For an explicitly rebased head, supply the land_assert_rebase ID and tuple from events_recent(type="landing.rebase_asserted").`)
Json landRequest(ref Caller c, LandRequest a)
{
    refuse("land_request", positive("rebase_assertion", a.rebase_assertion) ~ objectFaults(a.commit, a.base, a.tree));
    return c.company.landings.request(c.staff, ItemId(a.review_item.id), LandingTuple(a.commit, a.base, a.tree), a.rebase_assertion);
}

struct LandAssertRebase
{
    @doc("Reviewer-owned check ID") RefArg review_item;
    bool conflict_free;
    @doc(COMMIT) string commit;
    @doc(BASE) string base;
    @doc(TREE) string tree;
}

@tool("land_assert_rebase", "The active ticket assignee who performed a conflict-free linear rebase can assert the exact new commit, master base and tree. The assertion appears silently in the landing activity feed for managers. If the rebase needed conflict resolution, request review of that delta.")
Json landAssertRebase(ref Caller c, LandAssertRebase a)
{
    refuse("land_assert_rebase", (a.conflict_free ? null : ["conflict_free: Invalid input: expected true"]) ~ objectFaults(a.commit, a.base, a.tree));
    return c.company.landings.assertRebase(c.staff, ItemId(a.review_item.id), LandingTuple(a.commit, a.base, a.tree), a.conflict_free);
}

struct LandStatus
{
    @doc("Landing ID returned by land_request") RefArg landing;
}

@tool("land_status", "Read the durable state and diagnostics of a landing you requested. Managers can inspect any landing.")
Json landStatus(ref Caller c, LandStatus a)
{
    return c.company.landings.status(c.staff, a.landing.id);
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir;
    import std.array : join;
    import std.path : buildPath;
    import std.range : repeat;

    import vibe.data.json : parseJsonString;

    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.forgeaccounts : Connection, ForgeAccess, ProjectLink, Repository, TokenOwner;
    import headcount.company.org : Hire;
    import headcount.company.projects : DefineProject;
    import headcount.db : now;
    import headcount.tools : allTools;

    auto company = testCompany();
    scope (exit) company.close();
    const root = buildPath(tempDir, "headcount-pull-tools-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    company.db.context = new CompanyContext(root, "main");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    company.projects.define(DefineProject(by: manu, slug: "store", name: Nullable!string("Store")));
    const role = testPosition(company, "coder", "Coder", PositionId.init, "worker");
    company.db.run("UPDATE positions SET project_id=1 WHERE id=?", role);
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    company.forgeAccounts.connectToken(manu, Connection(installation: "user:42", credentialRef: "github-pat:abc", repositories: [Repository("acme/app", "501", "main")]),
        TokenOwner("42", "octo"));
    company.forgeAccounts.setAccess(manu, 1, 1, ForgeAccess.readWrite);
    company.forgeAccounts.link(manu, ProjectLink("store", 1, "501", Nullable!string("main")));
    const home = buildPath(root, "homes", "S-1");
    mkdirRecurse(home);
    const session = SessionId(company.db.insert("INSERT INTO sessions (staff_id,position_id,status,home_dir,created_at,updated_at) VALUES (?,?,'running',?,?,?)", ada, role, home, now(), now()));
    auto tools = allTools();
    auto asAda = Caller(company, ada, session), asManu = Caller(company, manu);
    Json call(ref Caller who, string tool, string args) => tools.call(who, tool, parseJsonString(args)).value;

    // A worker asks for a worktree, the host makes it, and the worker pushes it and opens a pull request, each read back by number.
    assert(collectExceptionMsg(call(asAda, "worktree_create", `{"name":"` ~ "nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn" ~ `"}`))
        == "Bad arguments for worktree_create: name: Too big: expected string to have <=64 characters");
    assert(collectExceptionMsg(call(asAda, "worktree_create", `{"folder":"x"}`)) == `Bad arguments for worktree_create: (root): Unrecognized key: "folder"`);
    assert(call(asAda, "worktree_create", `{}`)["operation"] == 1);
    assert(collectExceptionMsg(call(asAda, "worktree_status", `{}`)) == "Give either request or operation.");
    assert(call(asAda, "worktree_status", `{"operation":1}`)["status"] == "pending");
    company.db.run("INSERT INTO managed_worktrees (staff_id,session_id,project_id,account_id,repo_id,home,path,branch,base_ref,base,created_at,pushed_branch) "
        ~ "VALUES (?,?,1,1,'501',?,?,'ada/app','main','abc',?,'ada/app')", ada, session, home, buildPath(home, "app"), now());
    assert(call(asAda, "worktree_fetch", `{"name":"app"}`)["operation"] == 2);
    assert(call(asAda, "worktree_push", `{"name":"app","force_with_lease":true}`)["operation"] == 1);
    assert(call(asAda, "pr_create", `{"name":"app","title":"Vacuum the store","body":"Why"}`)["operation"] == 2);
    assert(call(asAda, "forge_op_status", `{"operation":2}`)["op"] == "pr_create");
    assert(collectExceptionMsg(call(asAda, "forge_op_status", `{"operation":0}`)) == "Bad arguments for forge_op_status: operation: Too small: expected number to be >0");
    company.db.run("UPDATE forge_write_ops SET state='ready', pr_number=4, result='{}' WHERE id=2");

    // Its author changes, comments on and closes it; a manager merges; issues go the same way.
    enum PR = `"pr":"https://github.com/acme/app/pull/4"`;
    assert(call(asAda, "pr_update", `{` ~ PR ~ `,"draft":false}`)["operation"] == 3);
    assert(call(asAda, "pr_comment", `{` ~ PR ~ `,"body":"Here","path":"a.d","line":3,"side":"RIGHT"}`)["operation"] == 4);
    assert(collectExceptionMsg(call(asAda, "pr_comment", `{` ~ PR ~ `,"body":"Here","line":0}`)) == "Bad arguments for pr_comment: line: Too small: expected number to be >0");
    assert(call(asAda, "pr_thread_resolve", `{` ~ PR ~ `,"thread":"PRRT_x"}`)["operation"] == 5);
    assert(collectExceptionMsg(call(asAda, "pr_merge", `{` ~ PR ~ `}`)) == "Only a manager can merge pull requests.");
    assert(call(asManu, "pr_merge", `{` ~ PR ~ `,"method":"rebase"}`)["operation"] == 6);
    assert(call(asAda, "pr_close", `{` ~ PR ~ `}`)["operation"] == 7);
    assert(call(asAda, "forge_issue_comment", `{"issue":"https://github.com/acme/app/issues/7","body":"Hi"}`)["operation"] == 8);
    assert(collectExceptionMsg(call(asAda, "forge_issue_comment", `{"issue":"https://github.com/acme/app/issues/7","body":""}`))
        == "Bad arguments for forge_issue_comment: body: Too small: expected string to have >=1 characters");
    assert(call(asAda, "forge_issue_close", `{"issue":"https://github.com/acme/app/issues/7","reason":"not_planned"}`)["operation"] == 9);
    assert(call(asAda, "worktree_remove", `{"name":"app","force":true}`)["operation"] == 3);

    // A landing is bound to three exact object IDs, refused as arguments when they are not that.
    assert(collectExceptionMsg(call(asAda, "land_review", `{"review_item":7,"round":1,"commit":"abc","base":"` ~ "b".repeat(40).join ~ `","tree":"` ~ "c".repeat(40).join ~ `"}`))
        == "Bad arguments for land_review: commit: Invalid string: must match pattern /^[0-9a-f]{40}$/");
    enum OBJECTS = `"commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","base":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","tree":"cccccccccccccccccccccccccccccccccccccccc"`;
    assert(collectExceptionMsg(call(asAda, "land_review", `{"review_item":7,"round":1,` ~ OBJECTS ~ `}`)) == "This check does not have a current independent review round.");
    assert(collectExceptionMsg(call(asAda, "land_assert_rebase", `{"review_item":7,"conflict_free":false,` ~ OBJECTS ~ `}`))
        == "Bad arguments for land_assert_rebase: conflict_free: Invalid input: expected true");
    assert(collectExceptionMsg(call(asAda, "land_request", `{"review_item":7,` ~ OBJECTS ~ `}`)) == "An active manager must request the landing.");
    assert(collectExceptionMsg(call(asManu, "land_status", `{"landing":3}`)) == "No accessible landing with that ID.");

    // A ticket's worktree is asked for by path.
    assert(collectExceptionMsg(call(asAda, "worktree_request", `{"ticket":"T-1","path":""}`)) == "Bad arguments for worktree_request: path: Too small: expected string to have >=1 characters");
    assert(collectExceptionMsg(call(asAda, "worktree_status", `{"request":5}`)) == "No such worktree request.");
}

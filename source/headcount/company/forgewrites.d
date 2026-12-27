/**
 * Workers' writes to a forge through the company's account: pushing a managed worktree's branch, opening and
 * changing pull requests, commenting, resolving review threads, merging, and changing issues.
 *
 * Nothing here calls a forge. A write is checked against what its requester may do and queued; the host,
 * which alone holds credentials, runs it and records the answer, which is read back by its number. The same
 * request made again while it waits is the same write, so a retried call never posts twice.
 *
 * While the forge limits an account, its writes wait in their order and are made once it may be asked again.
 * A merge waits only if it names the head it is for: else what is merged later may not be what was meant.
 */
module headcount.company.forgewrites;

import std.algorithm : all, any, canFind, filter, map;
import std.array : array, join;
import std.ascii : isAlphaNum;
import std.conv : to;
import std.string : strip, toLower;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.db : DB, found, now;
import headcount.company : Company;
import headcount.company.types;
import headcount.forge : Forge, Numbered;
import headcount.rawjson : quoted;

/// The most a title and a body may hold.
enum TITLE_LIMIT = 256, BODY_LIMIT = 60_000;

/// How a pull request is merged.
enum MergeMethod : string
{
    merge = "merge",
    squash = "squash",
    rebase = "rebase",
}

/// The side of a change an inline comment is on.
enum Side : string
{
    left = "LEFT",
    right = "RIGHT",
}

/// Why an issue is closed.
enum CloseReason : string
{
    completed = "completed",
    notPlanned = "not_planned",
}

/// A pull request to open from a pushed worktree.
struct NewPull
{
    string worktree;
    string title, body_;
    bool draft = true;
    Nullable!TicketId ticket;
}

/// What to change of a pull request.
struct PullChange
{
    string pr;
    Nullable!string title, body_;
    Nullable!bool draft;
}

/// A comment on a pull request: on the conversation, on a line, or in reply to an inline comment.
struct PullComment
{
    string pr, body_;
    Nullable!string path;
    Nullable!long line, startLine;
    Nullable!Side side;
    Nullable!long inReplyTo;
}

/// A merge to ask for: of a pull request named, or of the only one a ticket links.
struct Merge
{
    Nullable!string pr;
    Nullable!TicketId ticket;
    MergeMethod method;
    bool deleteBranch;
    Nullable!string head; /// the commit its head must still be
}

/// A change to an issue: a comment, a close or a reopening.
struct IssueChange
{
    string issue;
    Nullable!string body_;
    bool reopen;
    Nullable!CloseReason reason;
}

/// A write waiting to be made on a forge.
struct Queued
{
    long id;
    string kind;
    StaffId by;
    ProjectId project;
    Nullable!TicketId ticket;
    long account;
    string repository; /// its number on the forge
    long worktree, number; /// zero when the write has none
    Json args;
    Json done; /// the steps already taken of one that then had to wait, each true
}

/// A signed-off pull request that is to be marked ready for merging.
struct ReadyDue
{
    TicketId ticket;
    StaffId actor; /// who signed it off
    string pr, head;
    long account;
    string repository;
    long number;
}

/// A write that took longer than this has kept its requester waiting, who is then told what became of it.
enum long SLOW_MS = 60_000;

// The time now, in milliseconds since 1970.
private long nowMs()
{
    import std.datetime.systime : Clock;

    return Clock.currStdTime / 10_000 - 62_135_596_800_000;
}

// A moment given so, as people and programs read it.
private string moment(long ms)
{
    import core.time : msecs;
    import std.datetime : SysTime, unixTimeToStdTime, UTC;
    import headcount.db : timestamp;

    return timestamp(SysTime(unixTimeToStdTime(0), UTC()) + ms.msecs);
}

// A JSON object written part by part, in the order given, leaving out what has no value.
private struct Fields
{
    string text;

    void raw(string key, string value)
    {
        text ~= (text.length ? "," : "") ~ quoted(key) ~ ":" ~ value;
    }

    void put(string key, string value) { raw(key, quoted(value)); }
    void put(string key, bool value) { raw(key, value ? "true" : "false"); }
    void put(string key, long value) { raw(key, value.to!string); }
    void put(T)(string key, Nullable!T value)
    {
        if (value.isNull) return;
        static if (is(T == enum)) put(key, cast(string) value.get);
        else put(key, value.get);
    }

    string done() const => "{" ~ text ~ "}";
}

final class ForgeWrites
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    private Staff activeCaller(StaffId by)
    {
        const me = company.org.staff(by);
        if (me.status != StaffStatus.active) fail("Only active staff can change pull requests.");
        return me;
    }

    private static struct Reach
    {
        bool everywhere;
        ProjectId[] projects;

        bool covers(ProjectId p) const => everywhere || projects.canFind(p);
    }

    // The projects whose repositories a caller may write to: their role's, every one for a company-wide role, a person
    // or a manager, and those of the open tickets assigned to them.
    private Reach reach(StaffId by, SessionId session)
    {
        const me = activeCaller(by);
        if (me.kind == StaffKind.human || company.org.canManage(me)) return Reach(true);
        Position[] roles;
        if (session)
        {
            const s = company.sessions.get(session);
            if (s.staff_id == by && !s.position_id.isNull) roles = [company.org.position(s.position_id.get)];
        }
        if (!roles.length) roles = company.org.seatsOf(by);
        if (roles.any!(r => r.project_id.isNull)) return Reach(true);
        auto projects = roles.map!(r => r.project_id.get).array;
        foreach (row; db.all("SELECT project_id FROM tickets WHERE assignee_id=? AND project_id IS NOT NULL AND status NOT IN ('done','cancelled')", by))
            projects ~= ProjectId(row["project_id"].get!long);
        return Reach(false, projects);
    }

    private static struct Target
    {
        ProjectId project;
        long account;
        string repository; /// its number on the forge
        long number;
        string url;
        string name; /// the repository as the caller wrote it, or as the forge has it
        long generation, revision;
    }

    // The pull request a link names, through an account that may write, linked to a project the caller may use. A project
    // that links the repository read-only never lends write access, even when another links it read-write.
    private Target pullFor(StaffId by, SessionId session, string pr)
    {
        auto link = pr.strip;
        if (link.length && link[$ - 1] == '/') link = link[0 .. $ - 1];
        Forge forge;
        Nullable!Numbered named;
        foreach (f; company.forges)
            if (named.isNull)
            {
                named = f.pull(link);
                forge = f;
            }
        if (named.isNull) fail("Give a GitHub pull request URL, e.g. https://github.com/owner/repo/pull/12.");
        const written = named.get.repository, name = written.toLower;
        auto rows = db.all("SELECT p.project_id, p.account_id, p.repo_id, p.access FROM forge_project_repositories p JOIN forge_account_repositories r USING (account_id, repo_id) "
            ~ "JOIN projects j ON j.id=p.project_id WHERE r.name=? AND j.status='active' ORDER BY p.project_id", name);
        if (!rows.length) fail(written ~ " is not linked to an active project. A manager links it under Projects → Forge repositories.");
        const allowed = reach(by, session);
        auto mine = rows.filter!(r => allowed.covers(ProjectId(r["project_id"].get!long))).array;
        if (!mine.length) fail("Your role and assigned tickets do not cover a project that links " ~ written ~ ".");
        if (mine.any!(r => r["account_id"] != mine[0]["account_id"])) fail("Projects link " ~ written ~ " through different forge accounts. A manager links it through one account.");
        auto writable = mine.filter!(r => r["access"] == "read_write").array;
        if (!writable.length) fail("Your projects link " ~ written ~ " read-only. A manager allows writes under Projects → Forge repositories.");
        company.forgeAccounts.requireWritable(writable[0]["account_id"].get!long);
        return Target(ProjectId(writable[0]["project_id"].get!long), writable[0]["account_id"].get!long, writable[0]["repo_id"].get!string, named.get.number,
            forge.pullLink(name, named.get.number), written);
    }

    // The issue a link names, through an account that may write, linked to a project the caller has a role in.
    private Target issueFor(StaffId by, SessionId session, string issue)
    {
        if (company.org.staff(by).status != StaffStatus.active) fail("Only active staff can change GitHub issues.");
        Forge forge;
        Nullable!Numbered named;
        foreach (f; company.forges)
            if (named.isNull)
            {
                named = f.issue(issue.strip);
                forge = f;
            }
        if (named.isNull) fail("Give a GitHub issue URL such as https://github.com/owner/repo/issues/12.");
        auto rows = db.all("SELECT p.project_id, p.repo_id, r.name, p.account_id, a.generation, coalesce(v.revision,0) revision, p.access FROM forge_project_repositories p "
            ~ "JOIN forge_account_repositories r USING (account_id, repo_id) JOIN forge_accounts a ON a.id=p.account_id JOIN projects j ON j.id=p.project_id "
            ~ "LEFT JOIN forge_project_revisions v ON v.project_id=p.project_id WHERE j.status='active' AND lower(r.name)=? ORDER BY p.project_id", named.get.repository.toLower)
            .filter!(r => company.forgeFeed.holdsRoleIn(by, session, ProjectId(r["project_id"].get!long))).array;
        if (!rows.length) fail("This GitHub issue is outside the active project repositories you can access.");
        if (rows.any!(r => r["account_id"] != rows[0]["account_id"])) fail("More than one forge account links this repository. Ask a manager to use one account.");
        auto writable = rows.filter!(r => r["access"] == "read_write").array;
        if (!writable.length) fail("Your projects link " ~ rows[0]["name"].get!string ~ " read-only. A manager allows writes under Projects → Forge repositories.");
        const b = writable[0];
        company.forgeAccounts.requireWritable(b["account_id"].get!long);
        return Target(ProjectId(b["project_id"].get!long), b["account_id"].get!long, b["repo_id"].get!string, named.get.number, forge.issueLink(b["name"].get!string, named.get.number),
            b["name"].get!string, b["generation"].get!long, b["revision"].get!long);
    }

    // A pull request's title, body and draft state belong to its author, to the live tickets that link it, and to managers.
    private bool mayEdit(StaffId by, string repository, long number, string url)
    {
        if (company.org.canManage(company.org.staff(by))) return true;
        if (db.get("SELECT 1 FROM forge_write_ops WHERE op='pr_create' AND state='ready' AND staff_id=? AND repo_id=? AND pr_number=?", by, repository, number).found) return true;
        foreach (row; db.all("SELECT id FROM tickets WHERE (assignee_id=? OR owner_id=?) AND status IN ('open','in_progress','blocked','review','signed_off')", by, by))
            if (company.forgeFeed.linkedPulls(TicketId(row["id"].get!long)).any!(l => l.toLower == url)) return true;
        return false;
    }

    // Refuse a text longer than its limit, counted as the forge's clients count it, in UTF-16 units.
    private static void within(string value, size_t limit, string what)
    {
        import std.range : walkLength;
        import std.utf : byWchar;

        if (value.byWchar.walkLength > limit) fail(what ~ " is limited to " ~ limit.to!string ~ " characters.");
    }

    private static struct Op
    {
        string op;
        StaffId staff;
        Nullable!SessionId session;
        ProjectId project;
        Nullable!TicketId ticket;
        long account;
        string repository;
        Nullable!long worktree, pull;
        string args;
    }

    private Json queue(Op o)
    {
        auto pending = db.get("SELECT id FROM forge_write_ops WHERE state='pending' AND op=? AND staff_id=? AND repo_id=? AND worktree_id IS ? AND pr_number IS ? AND args=?",
            o.op, o.staff, o.repository, o.worktree, o.pull, o.args);
        const id = pending.found ? pending["id"].get!long
            : db.insert("INSERT INTO forge_write_ops (op,staff_id,session_id,project_id,ticket_id,account_id,repo_id,worktree_id,pr_number,args,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                o.op, o.staff, o.session, o.project, o.ticket, o.account, o.repository, o.worktree, o.pull, o.args, now());
        auto asked = Json(["operation": Json(id), "status": Json("pending")]);
        if (o.op == "push" || !waits(o.account, asked))
            asked["next"] = "Serve runs this within seconds. Read the result with forge_op_status(operation=" ~ id.to!string ~ ").";
        return asked;
    }

    // Say of a pending write that it waits for its account's limit to end, if it does.
    private bool waits(long account, ref Json pending)
    {
        const until = company.forgeAccounts.limitedUntil(account, nowMs());
        if (!until) return false;
        pending["waits_until"] = moment(until);
        pending["next"] = "GitHub limits this account until " ~ moment(until) ~ ". Serve keeps this write and makes it then. Do not ask for it again. If it takes more than a minute you are told what became of it.";
        return true;
    }

    private static Nullable!SessionId from(SessionId session) => session ? Nullable!SessionId(session) : Nullable!SessionId.init;

    private Json queuePull(string op, StaffId by, SessionId session, const Target t, Fields args, Nullable!TicketId ticket = Nullable!TicketId.init)
    {
        return queue(Op(op, by, from(session), t.project, ticket, t.account, t.repository, Nullable!long.init, Nullable!long(t.number), args.done));
    }

    /// Push the branch checked out in one of the caller's managed worktrees.
    Json push(StaffId by, SessionId session, string worktree, bool forceWithLease = false)
    {
        return db.tx({
            const s = company.worktrees.callerSession(by, session);
            const w = company.worktrees.own(by, s, worktree);
            company.forgeAccounts.requireWritableLink(w.project_id, w.repo_id);
            company.forgeAccounts.requireWritable(w.account_id);
            Fields args;
            args.put("force_with_lease", forceWithLease);
            return queue(Op("push", by, Nullable!SessionId(s.id), w.project_id, w.ticket_id, w.account_id, w.repo_id, Nullable!long(w.id), Nullable!long.init, args.done));
        });
    }

    /// Open a pull request for the branch last pushed from a worktree, against its project's base.
    Json open(StaffId by, SessionId session, NewPull p)
    {
        return db.tx({
            const s = company.worktrees.callerSession(by, session);
            const w = company.worktrees.own(by, s, p.worktree);
            company.forgeAccounts.requireWritableLink(w.project_id, w.repo_id);
            company.forgeAccounts.requireWritable(w.account_id);
            if (!w.pushed_branch.get("").length) fail(`Push the worktree first with worktree_push(name="` ~ p.worktree ~ `").`);
            const title = p.title.strip;
            if (!title.length) fail("Give the pull request a title.");
            within(title, TITLE_LIMIT, "The title");
            within(p.body_, BODY_LIMIT, "The body");
            Nullable!TicketId ticket = w.ticket_id;
            if (!p.ticket.isNull)
            {
                const t = company.tickets.get(p.ticket.get);
                if (t.assignee_id != Nullable!StaffId(by) || t.status == TicketStatus.done || t.status == TicketStatus.cancelled) fail("Name an open ticket assigned to you.");
                ticket = t.id;
            }
            auto base = db.get("SELECT base FROM forge_project_repositories WHERE project_id=? AND repo_id=?", w.project_id, w.repo_id);
            if (!base.found) fail("The worktree's project no longer links its repository.");
            Fields args;
            args.put("title", title);
            args.put("body", p.body_);
            args.put("head", w.pushed_branch.get);
            args.put("base", base["base"].get!string);
            args.put("draft", p.draft);
            return queue(Op("pr_create", by, Nullable!SessionId(s.id), w.project_id, ticket, w.account_id, w.repo_id, Nullable!long(w.id), Nullable!long.init, args.done));
        });
    }

    /// Change a pull request's title, body or draft state.
    Json change(StaffId by, SessionId session, PullChange c)
    {
        return db.tx({
            if (c.title.isNull && c.body_.isNull && c.draft.isNull) fail("Give a title, body or draft state to change.");
            if (!c.title.isNull && !c.title.get.strip.length) fail("A pull request title cannot be empty.");
            if (!c.title.isNull) within(c.title.get, TITLE_LIMIT, "The title");
            if (!c.body_.isNull) within(c.body_.get, BODY_LIMIT, "The body");
            const t = pullFor(by, session, c.pr);
            if (!mayEdit(by, t.repository, t.number, t.url)) fail("Only the PR's author, the assignee or owner of a live ticket that links it, or a manager can change it.");
            Fields args;
            args.put("url", t.url);
            if (!c.title.isNull) args.put("title", c.title.get.strip);
            args.put("body", c.body_);
            args.put("draft", c.draft);
            return queuePull("pr_update", by, session, t, args);
        });
    }

    /// Close a pull request without merging it. Its branch and its ticket stay.
    Json close(StaffId by, SessionId session, string pr)
    {
        return db.tx({
            const t = pullFor(by, session, pr);
            if (!mayEdit(by, t.repository, t.number, t.url)) fail("Only the PR's author, the assignee or owner of a live ticket that links it, or a manager can close it.");
            Fields args;
            args.put("url", t.url);
            return queuePull("pr_close", by, session, t, args);
        });
    }

    /// Comment on a pull request.
    Json comment(StaffId by, SessionId session, PullComment c)
    {
        import std.algorithm : startsWith;

        return db.tx({
            if (!c.body_.strip.length) fail("Write the comment body.");
            within(c.body_, BODY_LIMIT, "The body");
            const inline = !c.path.isNull || !c.line.isNull || !c.startLine.isNull || !c.side.isNull;
            if (!c.inReplyTo.isNull && inline) fail("A reply takes only in_reply_to and body; it joins that comment's thread.");
            if (inline && (c.path.isNull || c.line.isNull)) fail("An inline comment needs both path and line.");
            if (!c.path.isNull)
            {
                const p = c.path.get;
                if (!p.length || p.length > 1024 || p.any!(ch => ch < 0x20 || ch == 0x7f) || p.startsWith("/") || ("/" ~ p ~ "/").canFind("/../")) fail("Give path relative to the repository root.");
            }
            if (!c.startLine.isNull && !c.line.isNull && c.startLine.get >= c.line.get) fail("start_line must be before line.");
            const t = pullFor(by, session, c.pr);
            Fields args;
            args.put("url", t.url);
            args.put("body", c.body_);
            args.put("path", c.path);
            args.put("line", c.line);
            args.put("start_line", c.startLine);
            args.put("side", c.side);
            args.put("in_reply_to", c.inReplyTo);
            return queuePull("pr_comment", by, session, t, args);
        });
    }

    /// Resolve a review thread, or reopen it.
    Json resolve(StaffId by, SessionId session, string pr, string thread, bool resolved = true)
    {
        return db.tx({
            if (thread.length < 1 || thread.length > 200 || !thread.all!(c => c < 128 && (isAlphaNum(cast(char) c) || c == '_' || c == '=' || c == '-')))
                fail("Give the review thread node_id that pr_comments lists.");
            const t = pullFor(by, session, pr);
            Fields args;
            args.put("url", t.url);
            args.put("thread", thread);
            args.put("resolved", resolved);
            return queuePull("pr_resolve", by, session, t, args);
        });
    }

    private void manager(StaffId by)
    {
        if (!company.org.canManage(activeCaller(by))) fail("Only a manager can merge pull requests.");
    }

    /// A manager's merge of one pull request. The host checks it and pins its head when it runs.
    Json merge(StaffId by, SessionId session, Merge m)
    {
        import std.ascii : isDigit;

        return db.tx({
            manager(by);
            if (!m.head.isNull && (m.head.get.length != 40 || !m.head.get.all!(c => isDigit(c) || (c >= 'a' && c <= 'f')))) fail("Give head as a full 40-character commit SHA.");
            auto pr = m.pr;
            if (!m.ticket.isNull)
            {
                const name = "T-" ~ m.ticket.get.value.to!string;
                const linked = company.forgeFeed.linkedPulls(company.tickets.get(m.ticket.get).id);
                if (pr.isNull)
                {
                    if (linked.length != 1) fail(linked.length ? name ~ " links " ~ linked.length.to!string ~ " pull requests (" ~ linked.join(", ") ~ "). Name one with pr."
                        : name ~ " links no pull request. Name one with pr.");
                    pr = linked[0];
                }
                else
                {
                    auto wanted = pr.get.strip.toLower;
                    if (wanted.length && wanted[$ - 1] == '/') wanted = wanted[0 .. $ - 1];
                    if (!linked.any!(l => l.toLower == wanted)) fail(name ~ " does not link " ~ pr.get ~ ".");
                }
            }
            if (pr.isNull) fail("Name the pull request with pr, or a ticket that links exactly one.");
            const t = pullFor(by, session, pr.get);
            Fields args;
            args.put("url", t.url);
            args.put("method", cast(string) m.method);
            args.put("delete_branch", m.deleteBranch);
            args.put("head", m.head);
            return queuePull("pr_merge", by, session, t, args, m.ticket);
        });
    }

    /// Comment on an issue, or with `close` set close or reopen it, with a comment if one is given.
    Json issue(StaffId by, SessionId session, IssueChange c, bool close)
    {
        return db.tx({
            if ((!close || !c.body_.isNull) && !c.body_.get("").strip.length) fail("Write the comment body.");
            if (c.reopen && !c.reason.isNull) fail("A close reason applies only when closing an issue.");
            if (!c.body_.isNull) within(c.body_.get, BODY_LIMIT, "The body");
            const t = issueFor(by, session, c.issue);
            Fields args;
            args.put("url", t.url);
            args.put("number", t.number);
            args.put("generation", t.generation);
            args.put("revision", t.revision);
            args.put("project", t.project.value);
            args.put("body", c.body_);
            if (c.reopen) args.put("reopen", true);
            args.put("reason", c.reason);
            return queue(Op(close ? "issue_close" : "issue_comment", by, from(session), t.project, Nullable!TicketId.init, t.account, t.repository, Nullable!long.init, Nullable!long.init,
                args.done));
        });
    }

    /// What a queued write came to, for whoever asked for it or a manager.
    Json status(long operation, StaffId by)
    {
        auto row = db.get("SELECT * FROM forge_write_ops WHERE id=?", operation);
        if (!row.found) fail("No such forge operation.");
        if (row["staff_id"].get!long != by.value && !company.org.canManage(company.org.staff(by))) fail("Only the requester or a manager can read this result.");
        const state = row["state"].get!string;
        auto result = state == "ready" ? parseJsonString(row["result"].type == Json.Type.string ? row["result"].get!string : "{}") : Json.emptyObject;
        result["operation"] = row["id"];
        result["op"] = row["op"];
        result["status"] = state;
        if (state == "failed") result["error"] = row["error"];
        if (state == "pending" && row["op"].get!string != "push") waits(row["account_id"].get!long, result);
        return result;
    }

    /**
     * Whether a queued write may still be made, judged again as things are now: its requester is active, the
     * account still writes, the project it was queued through still links the repository through that account
     * with write access, and the requester still covers that project. Throws what to tell them otherwise.
     */
    void authorize(long operation)
    {
        auto op = db.get("SELECT * FROM forge_write_ops WHERE id=?", operation);
        const kind = op["op"].get!string;
        const by = StaffId(op["staff_id"].get!long);
        const session = op["session_id"].type == Json.Type.int_ ? SessionId(op["session_id"].get!long) : SessionId.init;
        const account = op["account_id"].get!long, repository = op["repo_id"].get!string;
        const project = ProjectId(op["project_id"].get!long);
        const args = parseJsonString(op["args"].get!string);
        if (kind == "issue_comment" || kind == "issue_close")
        {
            const t = issueFor(by, session, args["url"].get!string);
            if (t.account != account || t.repository != repository || t.project.value != args["project"].get!long || t.generation != args["generation"].get!long
                || t.revision != args["revision"].get!long) fail("The GitHub issue repository or account changed. Make the request again.");
            return;
        }
        activeCaller(by);
        company.forgeAccounts.requireWritable(account);
        if (kind == "push" || kind == "pr_create")
        {
            auto w = db.get("SELECT staff_id, project_id, account_id, repo_id, removed_at FROM managed_worktrees WHERE id=?", op["worktree_id"].get!long);
            if (!w.found || w["removed_at"].type == Json.Type.string || w["staff_id"].get!long != by.value) fail("The worktree is no longer one of yours.");
            const its = ProjectId(w["project_id"].get!long);
            if (!db.get("SELECT 1 FROM forge_project_repositories p JOIN projects j ON j.id=p.project_id WHERE p.project_id=? AND p.repo_id=? AND p.account_id=? AND j.status='active'",
                its, w["repo_id"].get!string, w["account_id"].get!long).found) fail("The worktree's project no longer links its repository through this forge account.");
            company.forgeAccounts.requireWritableLink(its, w["repo_id"].get!string);
            if (!reach(by, session).covers(its)) fail("Your role and assigned tickets no longer cover the worktree's project.");
            return;
        }
        const url = args["url"].get!string;
        const t = pullFor(by, session, url);
        if (t.account != account || t.repository != repository) fail("The repository is now linked through a different forge account. Make the request again.");
        // The project the write was queued through must still link the repository, whatever other projects allow.
        auto link = db.get("SELECT p.account_id FROM forge_project_repositories p JOIN projects j ON j.id=p.project_id WHERE p.project_id=? AND p.repo_id=? AND j.status='active'", project, repository);
        if (!link.found || link["account_id"].get!long != account) fail("The project no longer links the repository through this forge account. Make the request again.");
        if (t.project != project && !reach(by, session).covers(project)) fail("Your role and assigned tickets no longer cover the project used for this write.");
        company.forgeAccounts.requireWritableLink(project, repository);
        const number = op["pr_number"].get!long;
        if (kind == "pr_update" && !mayEdit(by, repository, number, url)) fail("Only the PR's author, the assignee or owner of a live ticket that links it, or a manager can change it.");
        if (kind == "pr_close" && !mayEdit(by, repository, number, url)) fail("Only the PR's author, the assignee or owner of a live ticket that links it, or a manager can close it.");
        if (kind == "pr_merge") manager(by);
    }

    // ── for whoever carries the writes out ──

    /**
     * The next write to be made through a forge's API. Those of an account the forge limits are left out, but
     * for a merge that names no head, which `lost` then says why it is not made. A push is made by whoever keeps the mirrors.
     */
    Nullable!Queued pending()
    {
        auto op = db.get("SELECT o.* FROM forge_write_ops o WHERE o.state='pending' AND o.op<>'push' AND ((o.op='pr_merge' AND json_extract(o.args,'$.head') IS NULL) "
            ~ "OR NOT EXISTS (SELECT 1 FROM forge_accounts a WHERE a.id=o.account_id AND a.state='rate_limited' AND a.paused_until>?)) ORDER BY o.id LIMIT 1", nowMs());
        if (!op.found) return Nullable!Queued.init;
        static long whole(const Json j) => j.type == Json.Type.int_ ? j.get!long : 0;
        Queued q = {id: op["id"].get!long, kind: op["op"].get!string, by: StaffId(op["staff_id"].get!long), project: ProjectId(op["project_id"].get!long),
            account: op["account_id"].get!long, repository: op["repo_id"].get!string, worktree: whole(op["worktree_id"]), number: whole(op["pr_number"]),
            args: parseJsonString(op["args"].get!string), done: op["result"].type == Json.Type.string ? parseJsonString(op["result"].get!string) : Json.emptyObject};
        if (whole(op["ticket_id"])) q.ticket = TicketId(whole(op["ticket_id"]));
        return Nullable!Queued(q);
    }

    /// Why a write cannot be made now that `pending` gave; null when it can.
    string lost(const Queued q)
    {
        if (q.kind != "pr_merge" || q.args["head"].type == Json.Type.string) return null;
        const until = company.forgeAccounts.limitedUntil(q.account, nowMs());
        return until ? "GitHub limits this account until " ~ moment(until) ~ ", so nothing was merged. Merge it then, or give the head it is to be merged at, and the merge waits by itself." : null;
    }

    // Tell whoever asked for a write what became of it, if that took so long that they no longer look.
    private void tellLate(long operation, string what)
    {
        import std.datetime.systime : SysTime;
        import headcount.company.events : Emit;

        auto op = db.get("SELECT op, staff_id, args, created_at FROM forge_write_ops WHERE id=?", operation);
        if (!op.found) return;
        if (nowMs() - (SysTime.fromISOExtString(op["created_at"].get!string).stdTime / 10_000 - 62_135_596_800_000) < SLOW_MS) return;
        const by = StaffId(op["staff_id"].get!long);
        const url = parseJsonString(op["args"].get!string)["url"];
        company.events.emit(Emit(type: "forge.write_settled", entity: company.refer(by), notify: [by], explicitOnly: true,
            summary: "GitHub write " ~ operation.to!string ~ " (" ~ op["op"].get!string ~ (url.type == Json.Type.string ? ", " ~ url.get!string : "") ~ "), which had to wait, " ~ what,
            payload: Json(["operation": Json(operation)])));
    }

    /// Record that a step of a write was taken, which is not taken again if what remains has to wait.
    void took(long operation, string step)
    {
        db.run("UPDATE forge_write_ops SET result=json_set(coalesce(result,'{}'), '$.' || ?, json('true')) WHERE id=? AND state='pending'", step, operation);
    }

    /// Record that a write was made, with what it answers its requester.
    void made(long operation, Json result)
    {
        Nullable!long number;
        if (result["number"].type == Json.Type.int_) number = result["number"].get!long;
        db.tx({
            db.run("UPDATE forge_write_ops SET state='ready', result=?, pr_number=coalesce(pr_number, ?), finished_at=? WHERE id=? AND state='pending'", result.toString, number, now(), operation);
            tellLate(operation, "was made. Read its result with forge_op_status(operation=" ~ operation.to!string ~ ").");
        });
    }

    /// Record that a write was not made, and why.
    void refused(long operation, string why)
    {
        db.tx({
            db.run("UPDATE forge_write_ops SET state='failed', error=?, finished_at=? WHERE id=? AND state='pending'", why.length > 2000 ? why[0 .. 2000] : why, now(), operation);
            tellLate(operation, "failed: " ~ (why.length > 300 ? why[0 .. 300] : why));
        });
    }

    /// Whether a project that links a repository holds its pull requests to their required checks.
    bool gated(string repository)
    {
        return db.get("SELECT 1 FROM forge_ci_projects g JOIN forge_project_repositories p ON p.project_id=g.project_id WHERE p.repo_id=? AND g.enforced=1", repository).found;
    }

    /// Refuse unless the worktree a pull request was asked from still has that branch pushed.
    void requirePushed(const Queued q, string branch)
    {
        auto w = db.get("SELECT staff_id, pushed_branch FROM managed_worktrees WHERE id=?", q.worktree);
        if (!w.found || w["staff_id"].get!long != q.by.value || w["pushed_branch"].type != Json.Type.string || w["pushed_branch"].get!string != branch)
            fail("The worktree no longer has that pushed branch. Push it again.");
    }

    /// Put a pull request just opened on the ticket it was opened for.
    void link(const Queued q, string repositoryName, string branch, string pr, string title)
    {
        import headcount.company.coderefs : CodeTarget;

        CodeTarget target = {repo_url: Nullable!string("https://github.com/" ~ repositoryName), branch: Nullable!string("refs/heads/" ~ branch), pr_url: Nullable!string(pr),
            title: Nullable!string(title)};
        company.codeRefs.add(q.ticket.get, q.by, target);
    }

    /// Say on a ticket what became of one of its pull requests: to those it concerns, and in its log.
    void transition(TicketId ticket, StaffId by, string type, string summary, Json payload)
    {
        import headcount.company.events : Emit;

        db.tx({
            company.events.emit(Emit(type: type, entity: company.refer(ticket), actor: by, summary: summary, payload: payload, explicitOnly: true));
            company.tickets.log(ticket, by, "note", summary);
        });
    }

    /// Say that a pull request was merged through the server, to everyone its tickets and project concern.
    void merged(const Queued q, string summary, Json payload)
    {
        import headcount.company.pullmerges : MergeNews, PullMerge;

        company.pullMerges.record(PullMerge(q.repository, q.number, payload["pr"].get!string, payload["head"].get!string, payload["commit"].get!string, payload["base"].get!string),
            MergeNews(actor: q.by, confirmed: true, tickets: q.ticket.isNull ? null : [q.ticket.get], project: Nullable!ProjectId(q.project), summary: summary, payload: payload));
    }

    /// The branches of a repository that projects build on, which are never deleted.
    string[] bases(string repository)
    {
        return db.all("SELECT base FROM forge_project_repositories WHERE repo_id=?", repository).map!(r => r["base"].get!string).array;
    }

    /**
     * The pull requests of signed-off tickets not yet dealt with: each head once, where the ticket's project
     * links the repository read-write through an account that writes.
     */
    ReadyDue[] dueReady()
    {
        ReadyDue[] due;
        foreach (row; db.all("SELECT id, owner_id FROM tickets WHERE status='signed_off' AND project_id IS NOT NULL ORDER BY id"))
        {
            const ticket = TicketId(row["id"].get!long);
            auto signed = company.reviews.signOff(ticket);
            if (signed.isNull || signed.get.heads.isNull) continue;
            foreach (head; signed.get.heads.get)
            {
                Nullable!Numbered named;
                foreach (f; company.forges)
                    if (named.isNull) named = f.pull(head.pr);
                if (named.isNull || db.get("SELECT 1 FROM forge_pr_ready WHERE ticket_id=? AND pr=? AND head=?", ticket, head.pr, head.head).found) continue;
                auto binding = db.get("SELECT p.account_id, p.repo_id FROM forge_project_repositories p JOIN forge_account_repositories r USING (account_id, repo_id) "
                    ~ "JOIN forge_accounts a ON a.id=p.account_id JOIN tickets t ON t.project_id=p.project_id WHERE t.id=? AND r.name=? AND p.access='read_write' "
                    ~ "AND a.access='read_write' AND a.state<>'disconnected'", ticket, named.get.repository.toLower);
                if (!binding.found) continue;
                auto event = db.get("SELECT actor_id FROM events WHERE id=?", signed.get.eventId);
                const actor = event.found && event["actor_id"].type == Json.Type.int_ ? event["actor_id"].get!long : row["owner_id"].get!long;
                due ~= ReadyDue(ticket, StaffId(actor), head.pr, head.head, binding["account_id"].get!long, binding["repo_id"].get!string, named.get.number);
            }
        }
        return due;
    }

    /// Record how marking a signed-off head ready ended: "done", "held", "skipped" or "failed". It is not tried again.
    void readied(const ReadyDue d, string state, string detail)
    {
        db.run("INSERT OR REPLACE INTO forge_pr_ready VALUES (?,?,?,?,?,?)", d.ticket, d.pr, d.head, state, detail, now());
    }
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir;
    import std.path : buildPath;
    import std.range : repeat;

    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.forgeaccounts : Connection, ForgeAccess, ProjectLink, Repository, TokenOwner;
    import headcount.company.org : Hire;
    import headcount.company.projects : DefineProject;
    import headcount.company.tickets : CreateTicket, TicketPatch;

    auto company = testCompany();
    scope (exit) company.close();
    const root = buildPath(tempDir, "headcount-forgewrites-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    company.db.context = new CompanyContext(root, "main");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    company.projects.define(DefineProject(by: manu, slug: "store", name: Nullable!string("Store")));
    const role = testPosition(company, "coder", "Coder", PositionId.init, "worker");
    company.db.run("UPDATE positions SET project_id=1 WHERE id=?", role);
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    company.forgeAccounts.connectToken(manu, Connection(installation: "user:42", credentialRef: "github-pat:abc", repositories: [Repository("acme/app", "501", "main")]),
        TokenOwner("42", "octo"));
    company.forgeAccounts.link(manu, ProjectLink("store", 1, "501", Nullable!string("main")));
    auto writes = company.forgeWrites;
    enum PR = "https://github.com/Acme/App/pull/4";
    const home = buildPath(root, "homes", "S-1");
    mkdirRecurse(home);
    const session = SessionId(company.db.insert("INSERT INTO sessions (staff_id,position_id,status,home_dir,created_at,updated_at) VALUES (?,?,'running',?,?,?)", ada, role, home, now(), now()));
    company.db.run("INSERT INTO managed_worktrees (staff_id,session_id,project_id,account_id,repo_id,home,path,branch,base_ref,base,created_at) VALUES (?,?,1,1,'501',?,?,'ada/app','main','abc',?)",
        ada, session, home, buildPath(home, "app"), now());

    // Nothing is written through an account that only reads.
    assert(collectExceptionMsg(writes.push(ada, session, "app"))
        == "The forge account for this repository is read-only. A human manager allows writes in Company Settings → Forge accounts.");
    company.forgeAccounts.setAccess(manu, 1, 1, ForgeAccess.readWrite);

    // A push is queued once however often it is asked for; a pull request needs the push first.
    auto pushed = writes.push(ada, session, "app", true);
    assert(pushed["operation"] == 1 && pushed["next"] == "Serve runs this within seconds. Read the result with forge_op_status(operation=1)." && writes.push(ada, session, "app", true)["operation"] == 1);
    assert(company.db.get("SELECT args FROM forge_write_ops WHERE id=1")["args"] == `{"force_with_lease":true}` && writes.push(ada, session, "app")["operation"] == 2);
    assert(collectExceptionMsg(writes.open(ada, session, NewPull("app", "Vacuum"))) == `Push the worktree first with worktree_push(name="app").`);
    company.db.run("UPDATE managed_worktrees SET pushed_branch='ada/app', pushed_head='abc'");
    assert(collectExceptionMsg(writes.open(ada, session, NewPull("app", "  "))) == "Give the pull request a title.");
    assert(collectExceptionMsg(writes.open(ada, session, NewPull("app", "x".repeat(257).join))) == "The title is limited to 256 characters.");
    assert(writes.open(ada, session, NewPull("app", " Vacuum the store ", "Why"))["operation"] == 3);
    assert(company.db.get("SELECT args FROM forge_write_ops WHERE id=3")["args"] == `{"title":"Vacuum the store","body":"Why","head":"ada/app","base":"main","draft":true}`);
    writes.authorize(1);
    writes.authorize(3);

    // A pull request is changed by its author, by whoever holds a live ticket linking it, or by a manager.
    assert(collectExceptionMsg(writes.change(ada, session, PullChange(PR))) == "Give a title, body or draft state to change.");
    assert(collectExceptionMsg(writes.change(ada, session, PullChange("https://github.com/acme/other/pull/1", Nullable!string("t"))))
        == "acme/other is not linked to an active project. A manager links it under Projects → Forge repositories.");
    assert(collectExceptionMsg(writes.change(ada, session, PullChange(PR, Nullable!string("New"))))
        == "Only the PR's author, the assignee or owner of a live ticket that links it, or a manager can change it.");
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Vacuum", assignee: "ada", project: "store"));
    company.tickets.update(ticket, ada, TicketPatch(result: Nullable!string("See https://github.com/acme/app/pull/4")));
    assert(writes.change(ada, session, PullChange(PR ~ "/", Nullable!string(" New "), Nullable!string.init, Nullable!bool(false)))["operation"] == 4);
    auto queued = company.db.get("SELECT * FROM forge_write_ops WHERE id=4");
    assert(queued["args"] == `{"url":"https://github.com/acme/app/pull/4","title":"New","draft":false}` && queued["pr_number"] == 4 && queued["repo_id"] == "501");
    writes.authorize(4);
    assert(collectExceptionMsg(writes.close(bob, SessionId.init, PR)) == "Only the PR's author, the assignee or owner of a live ticket that links it, or a manager can close it.");
    assert(writes.close(manu, SessionId.init, PR)["operation"] == 5);

    // Comments: on the conversation, on a line, or in reply; a thread is resolved by its node.
    assert(collectExceptionMsg(writes.comment(ada, session, PullComment(PR, " "))) == "Write the comment body.");
    assert(collectExceptionMsg(writes.comment(ada, session, PullComment(PR, "x", Nullable!string("a.d")))) == "An inline comment needs both path and line.");
    assert(collectExceptionMsg(writes.comment(ada, session, PullComment(PR, "x", Nullable!string("../a.d"), Nullable!long(3)))) == "Give path relative to the repository root.");
    assert(collectExceptionMsg(writes.comment(ada, session, PullComment(PR, "x", Nullable!string("a.d"), Nullable!long(3), Nullable!long(3)))) == "start_line must be before line.");
    assert(collectExceptionMsg(writes.comment(ada, session, PullComment(PR, "x", Nullable!string("a.d"), Nullable!long(3), Nullable!long.init, Nullable!Side.init, Nullable!long(9))))
        == "A reply takes only in_reply_to and body; it joins that comment's thread.");
    assert(writes.comment(ada, session, PullComment(PR, "Here", Nullable!string("a.d"), Nullable!long(3), Nullable!long.init, Nullable!Side(Side.left)))["operation"] == 6);
    assert(company.db.get("SELECT args FROM forge_write_ops WHERE id=6")["args"] == `{"url":"https://github.com/acme/app/pull/4","body":"Here","path":"a.d","line":3,"side":"LEFT"}`);
    assert(collectExceptionMsg(writes.resolve(ada, session, PR, "no good")) == "Give the review thread node_id that pr_comments lists.");
    assert(writes.resolve(ada, session, PR, "PRRT_abc=", false)["operation"] == 7);

    // Only a manager merges: a pull request named, or the one a ticket links.
    assert(collectExceptionMsg(writes.merge(ada, session, Merge())) == "Only a manager can merge pull requests.");
    assert(collectExceptionMsg(writes.merge(manu, SessionId.init, Merge())) == "Name the pull request with pr, or a ticket that links exactly one.");
    assert(collectExceptionMsg(writes.merge(manu, SessionId.init, Merge(head: Nullable!string("abc")))) == "Give head as a full 40-character commit SHA.");
    assert(collectExceptionMsg(writes.merge(manu, SessionId.init, Merge(pr: Nullable!string("https://github.com/acme/app/pull/9"), ticket: Nullable!TicketId(ticket))))
        == "T-1 does not link https://github.com/acme/app/pull/9.");
    assert(writes.merge(manu, SessionId.init, Merge(ticket: Nullable!TicketId(ticket), method: MergeMethod.squash, deleteBranch: true))["operation"] == 8);
    auto merge = company.db.get("SELECT * FROM forge_write_ops WHERE id=8");
    assert(merge["args"] == `{"url":"https://github.com/acme/app/pull/4","method":"squash","delete_branch":true}` && merge["ticket_id"] == 1);
    writes.authorize(8);

    // Issues are commented on, closed and reopened the same way.
    enum ISSUE = "https://github.com/acme/app/issues/7";
    assert(collectExceptionMsg(writes.issue(ada, session, IssueChange("nope"), false)) == "Write the comment body.");
    assert(collectExceptionMsg(writes.issue(ada, session, IssueChange("nope", Nullable!string("Hi")), false)) == "Give a GitHub issue URL such as https://github.com/owner/repo/issues/12.");
    assert(collectExceptionMsg(writes.issue(ada, session, IssueChange(ISSUE, Nullable!string.init, true, Nullable!CloseReason(CloseReason.completed)), true))
        == "A close reason applies only when closing an issue.");
    assert(writes.issue(ada, session, IssueChange(ISSUE, Nullable!string("Hi")), false)["operation"] == 9);
    assert(writes.issue(ada, session, IssueChange(ISSUE, Nullable!string.init, false, Nullable!CloseReason(CloseReason.notPlanned)), true)["operation"] == 10);
    const closing = company.db.get("SELECT args FROM forge_write_ops WHERE id=10")["args"].get!string;
    assert(closing == `{"url":"https://github.com/acme/app/issues/7","number":7,"generation":1,"revision":1,"project":1,"reason":"not_planned"}`, closing);
    writes.authorize(9);

    // A result is read by its requester or a manager; and a write queued is refused when what allowed it has gone.
    assert(writes.status(3, ada)["status"] == "pending" && writes.status(3, ada)["op"] == "pr_create" && collectExceptionMsg(writes.status(3, bob)) == "Only the requester or a manager can read this result.");
    company.db.run("UPDATE forge_write_ops SET state='ready', result=? WHERE id=3", `{"pr":"https://github.com/acme/app/pull/4","number":4}`);
    assert(writes.status(3, manu)["number"] == 4 && collectExceptionMsg(writes.status(99, manu)) == "No such forge operation.");
    company.forgeAccounts.link(manu, ProjectLink("store", 1, "501", Nullable!string("main"), Nullable!ForgeAccess(ForgeAccess.readOnly)));
    assert(collectExceptionMsg(writes.authorize(1)) == "P:store links this repository read-only. A manager allows writes under Projects → Forge repositories.");
    assert(collectExceptionMsg(writes.authorize(4)) == "Your projects link acme/app read-only. A manager allows writes under Projects → Forge repositories.");
    assert(collectExceptionMsg(writes.authorize(9)) == "Your projects link acme/app read-only. A manager allows writes under Projects → Forge repositories.");
}

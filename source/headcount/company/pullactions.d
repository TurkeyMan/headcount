/**
 * What reviews ask of a ticket's pull requests, for the host to carry out: marked ready once a round passes
 * on their heads, returned to draft when a new round begins; and the watch on how far each open pull request
 * has fallen behind the branch it builds on.
 *
 * Nothing here calls a forge. The review tools queue the actions; the host reads the pull request, asks
 * here what the review record allows now, changes the pull request and records how it ended. A forge cannot
 * make "ready" hold only at one head, so ready is a signal checked before and after: an action whose change
 * may have reached the forge is marked so first, and is settled against the forge later, never dropped.
 */
module headcount.company.pullactions;

import std.algorithm : any, canFind, filter, map;
import std.array : array;
import std.conv : to;
import std.string : toLower;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.db : DB, found, now;
import headcount.company : Company;
import headcount.company.forgeaccounts : ForgeAccess;
import headcount.company.reviews : Round;
import headcount.company.types;

/// How often an action that failed is tried before it is given up.
enum ACTION_ATTEMPTS = 3;

/// No connected account can do this, found before anything was asked of a forge: trying again cannot help.
class ForgeUnavailable : HeadcountError
{
    this(string msg, string file = __FILE__, size_t line = __LINE__)
    {
        super(msg, file, line);
    }
}

/// A change a review asked of a pull request.
struct Action
{
    long id;
    TicketId ticket;
    string pr;
    bool ready; /// to be marked ready; otherwise returned to draft
    EventId request; /// the review round that asked
    StaffId actor;
    long attempts;
    bool uncertain; /// the change may have reached the forge already
}

/// What the review record allows of an action now.
struct Allowed
{
    string refusal; /// why not; empty when it may go ahead
    long round;
    string head; /// the head the pass covers, for marking ready
}

/// Where a ticket's pull request is reached.
struct Reach
{
    long account;
    string repository;
    long number;
}

/// An open ticket's pull requests, to see how far behind each is.
struct TicketPulls
{
    TicketId ticket;
    Nullable!StaffId assignee;
    string[] pulls;
    long limit; /// how many commits behind earns a nudge; zero for never
}

final class PullActions
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// Whether anything waits: an action due at a time, given as text.
    bool anyDue(string at)
    {
        return db.get("SELECT 1 FROM pr_actions WHERE state='pending' AND next_at<=? LIMIT 1", at).found;
    }

    /// The next action due. Of one pull request only the oldest may run, so that an older one never undoes a newer.
    Nullable!Action next(string at)
    {
        auto row = db.get("SELECT a.* FROM pr_actions a WHERE a.state='pending' AND a.next_at<=? AND NOT EXISTS (SELECT 1 FROM pr_actions o WHERE o.pr=a.pr AND o.state='pending' "
            ~ "AND o.id<a.id) ORDER BY a.id LIMIT 1", at);
        if (!row.found) return Nullable!Action.init;
        return Nullable!Action(Action(row["id"].get!long, TicketId(row["ticket_id"].get!long), row["pr"].get!string, row["action"].get!string == "ready",
            EventId(row["request_event_id"].get!long), StaffId(row["actor_id"].get!long), row["attempts"].get!long, row["mutating_at"].type == Json.Type.string));
    }

    /// What the review record allows of an action as it stands: its round must still be the ticket's latest.
    Allowed allowed(const Action a)
    {
        auto round = db.one!Round("SELECT * FROM review_rounds WHERE request_event_id=?", a.request);
        if (round.isNull) return Allowed("The review round is gone.");
        const r = round.get;
        auto latest = db.get("SELECT id FROM events WHERE type='review.requested' AND entity_type='ticket' AND entity_id=? ORDER BY id DESC LIMIT 1", r.ticket_id);
        if (!r.superseded_at.isNull || !latest.found || latest["id"].get!long != r.request_event_id.value) return Allowed("A later review round replaced this one.");
        if (!a.ready) return Allowed(null, r.round);
        if (r.result_json.isNull || parseJsonString(r.result_json.get)["verdict"] != Json("pass")) return Allowed("Round " ~ r.round.to!string ~ " has no PASS.");
        auto item = db.get("SELECT state FROM items WHERE id=?", r.item_id);
        if (!item.found || item["state"].get!string != "done") return Allowed("The review check is no longer passed.");
        foreach (head; company.reviews.headsOf(r).current_heads)
            if (head.pr == a.pr) return Allowed(null, r.round, head.head);
        return Allowed("Round " ~ r.round.to!string ~ " does not cover " ~ a.pr ~ ".");
    }

    /// The same, asked again after the forge was waited for: the action itself must still be waiting.
    Allowed still(const Action a)
    {
        auto row = db.get("SELECT state FROM pr_actions WHERE id=?", a.id);
        if (!row.found || row["state"].get!string != "pending") return Allowed("A later review action replaced this one.");
        return allowed(a);
    }

    /// Record how an action ended: "done", "skipped" or "failed".
    void finish(const Action a, string state, string detail)
    {
        db.run("UPDATE pr_actions SET state=?, detail=?, attempts=?, finished_at=? WHERE id=? AND state='pending'", state, detail, a.attempts, now(), a.id);
    }

    /// Mark, or clear, that an action's change may have reached the forge. Marked before the change is asked for.
    void uncertain(ref Action a, bool on)
    {
        a.uncertain = on;
        db.run("UPDATE pr_actions SET mutating_at=? WHERE id=?", on ? Nullable!string(now()) : Nullable!string.init, a.id);
    }

    /// An action failed and is tried again at a time.
    void retry(const Action a, string why, string at)
    {
        db.run("UPDATE pr_actions SET attempts=?, detail=?, next_at=? WHERE id=? AND state='pending'", a.attempts, why, at, a.id);
    }

    /// Say on the ticket what became of its pull request.
    void tell(const Action a, string type, string summary, Json payload)
    {
        company.forgeWrites.transition(a.ticket, a.actor, type, summary, payload);
    }

    /**
     * Where a ticket's pull request is reached: through the account by which the ticket's own project links
     * its repository, never another project's. To change it, the link and the account must both allow writes.
     */
    Reach reach(TicketId ticket, string pr, bool write)
    {
        import std.array : split;

        const parts = pr.split("/");
        if (parts.length < 7) throw new ForgeUnavailable("that is not a pull request link");
        const name = (parts[3] ~ "/" ~ parts[4]).toLower;
        auto row = db.get("SELECT p.account_id, p.repo_id, a.access, p.access link_access FROM tickets t JOIN projects j ON j.id=t.project_id "
            ~ "JOIN forge_project_repositories p ON p.project_id=j.id JOIN forge_account_repositories r ON r.account_id=p.account_id AND r.repo_id=p.repo_id "
            ~ "JOIN forge_accounts a ON a.id=p.account_id WHERE t.id=? AND r.name=? AND j.status='active' AND a.state<>'disconnected' AND a.credential_ref IS NOT NULL", ticket, name);
        if (!row.found)
            throw new ForgeUnavailable("the ticket's project does not link " ~ name ~ " through a connected forge account. A manager links it under Projects → Forge repositories");
        if (write && row["link_access"].get!string != ForgeAccess.readWrite)
            throw new ForgeUnavailable("the ticket's project links " ~ name ~ " read-only. A manager allows writes under Projects → Forge repositories");
        if (write && row["access"].get!string != ForgeAccess.readWrite)
            throw new ForgeUnavailable("the ticket's project links " ~ name ~ " through a read-only forge account. A human manager allows writes for it in Company Settings → Forge accounts");
        long number;
        try number = parts[6].to!long;
        catch (Exception) throw new ForgeUnavailable("that is not a pull request link");
        return Reach(row["account_id"].get!long, row["repo_id"].get!string, number);
    }

    // ── falling behind ──

    /// The pull requests of every open ticket, or of one if it is open: those its latest review round covers, and any its result names.
    TicketPulls[] ticketPulls(TicketId only = TicketId.init)
    {
        TicketPulls[] all;
        foreach (row; db.all("SELECT id, assignee_id, result, project_id FROM tickets WHERE status IN ('open','in_progress','blocked','review','signed_off') AND (?1=0 OR id=?1)", only))
        {
            const ticket = TicketId(row["id"].get!long);
            string[] pulls;
            if (row["result"].type == Json.Type.string)
                foreach (forge; company.forges) pulls ~= forge.pullsIn(row["result"].get!string);
            auto round = db.one!Round("SELECT * FROM review_rounds WHERE ticket_id=? ORDER BY round DESC LIMIT 1", ticket);
            if (!round.isNull)
                foreach (head; company.reviews.headsOf(round.get).current_heads) pulls ~= head.pr;
            string[] valid;
            foreach (pr; pulls)
                if (!valid.canFind(pr) && company.forges.any!(f => !f.pull(pr).isNull)) valid ~= pr;
            if (!valid.length) continue;
            long limit = company.forgeAccounts.behindLimit();
            if (row["project_id"].type == Json.Type.int_)
            {
                auto own = db.get("SELECT rebase_behind_limit n FROM projects WHERE id=?", row["project_id"].get!long);
                if (own.found && own["n"].type == Json.Type.int_) limit = own["n"].get!long;
            }
            TicketPulls t = {ticket: ticket, pulls: valid, limit: limit};
            if (row["assignee_id"].type == Json.Type.int_) t.assignee = StaffId(row["assignee_id"].get!long);
            all ~= t;
        }
        return all;
    }

    /**
     * The open ticket a pull request is measured for, as things stand: the one given while it still names it,
     * else the first that does. Null when none does, or its limit is off.
     */
    Nullable!TicketPulls watching(TicketId ticket, string pr)
    {
        foreach (all; [ticket, TicketId.init])
            foreach (t; ticketPulls(all))
                if (t.pulls.canFind(pr)) return t.limit > 0 ? Nullable!TicketPulls(t) : Nullable!TicketPulls.init;
        return Nullable!TicketPulls.init;
    }

    /// Whether somebody was told that a pull request is past its limit, and it has not come back since.
    bool told(string pr)
    {
        return db.get("SELECT 1 FROM pr_behind WHERE pr=? AND nudged<>0", pr).found;
    }

    /// A pull request is no longer watched: it closed, its limit is off, or its ticket's project does not reach it.
    void forget(string pr)
    {
        db.run("DELETE FROM pr_behind WHERE pr=?", pr);
    }

    /// Forget every pull request but those just looked at, so that a ticket opened again starts afresh.
    void keepOnly(const string[] seen)
    {
        foreach (row; db.all("SELECT pr FROM pr_behind"))
            if (!seen.canFind(row["pr"].get!string)) forget(row["pr"].get!string);
    }

    /// Record how far behind a pull request is, and tell its ticket's assignee once each time it crosses the limit.
    void behind(TicketId ticket, Nullable!StaffId assignee, string pr, long limit, long by, string branch)
    {
        import headcount.company.events : Emit;

        db.tx({
            auto previous = db.get("SELECT nudged FROM pr_behind WHERE pr=?", pr);
            long nudged = by > limit && previous.found ? previous["nudged"].get!long : 0;
            if (by > limit && !nudged && !assignee.isNull)
            {
                company.events.emit(Emit(type: "pr.behind", entity: company.refer(ticket), notify: [assignee.get], urgent: true, explicitOnly: true,
                    summary: "T-" ~ ticket.value.to!string ~ ": " ~ pr ~ " is " ~ by.to!string ~ " commits behind " ~ branch ~ " (limit " ~ limit.to!string ~ "). Rebase it onto " ~ branch
                        ~ ". If the PR has a PASS and the rebase is trivial (no conflicts in files you changed), push and call review_rebase; "
                        ~ "if you resolved conflicts or changed behaviour, push and call review_request for a delta round.",
                    payload: Json(["pr": Json(pr), "behind_by": Json(by), "limit": Json(limit), "branch": Json(branch)])));
                nudged = 1;
            }
            db.run("INSERT INTO pr_behind (pr,ticket_id,behind_by,limit_n,nudged,checked_at) VALUES (?,?,?,?,?,?) ON CONFLICT(pr) DO UPDATE SET ticket_id=excluded.ticket_id, "
                ~ "behind_by=excluded.behind_by, limit_n=excluded.limit_n, nudged=excluded.nudged, checked_at=excluded.checked_at", pr, ticket, by, limit, nudged, now());
        });
    }
}

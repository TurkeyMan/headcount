/// Tickets, their log and status rules, and the scope, risk, consideration and check items on tickets and projects.
module headcount.company.tickets;

import std.algorithm : all, any, canFind, filter, map, min, startsWith;
import std.array : array, join, split;
import std.conv : to;
import std.regex : ctRegex, matchFirst, replaceAll;
import std.traits : EnumMembers;
import std.typecons : Nullable;

import vibe.data.json : deserializeJson, Json, parseJsonString, serializeToJson, serializeToJsonString;

import headcount.db : DB, found, now, P;
import headcount.company : Company, notPorted;
import headcount.company.events : Delivery, Emit;
import headcount.company.kb : Criterion;
import headcount.company.projects : Milestone, MilestoneStatus, Template, TemplateItem;
import headcount.company.types;

/// A ticket to file.
struct CreateTicket
{
    StaffId by;
    string title, label;
    Nullable!TicketKind kind; /// null takes the template's kind, else a task
    Nullable!string brief; /// null takes the template's brief
    string template_, owner, assignee, project;
    MilestoneId milestone;
    TicketId parent;
    Priority priority = Priority.normal;
    Nullable!string due_at;
    string[] tags;
    Nullable!(string[]) workdirs; /// null inherits the parent's
    TicketId[] depends_on;
    TemplateItem[] items;
    TicketId origin_ticket;
    SessionId origin_session, session;
    string issue_url;
}

/// A change to a ticket. A null leaves that part as it is.
struct TicketPatch
{
    Nullable!TicketStatus status;
    Nullable!TicketKind kind;
    Nullable!Priority priority;
    Nullable!string title, label, brief, due_at, owner, assignee, now, result;
    Nullable!(string[]) workdirs, tags;
    TicketId[] add_depends_on;
    Nullable!string project;
    Nullable!MilestoneId milestone; /// zero clears it
    Nullable!string issue_url;
}

/// Which tickets to list.
struct TicketQuery
{
    Nullable!TicketStatus status;
    Nullable!TicketKind kind;
    string assignee, owner, project;
    string[] tags;
    bool open_only, unassigned;
    string query;
    long limit = 50;
}

enum BlockerKind : string
{
    explicit = "explicit", /// the ticket's status says so
    dependency = "dependency", /// a ticket it depends on is still open
}

/// One thing that keeps a ticket from moving.
struct Blocker
{
    import vibe.data.serialization : embedNullable;

    BlockerKind kind;
    @embedNullable Nullable!string reason; /// explicit: why
    @embedNullable Nullable!string ref_, title; /// dependency: which ticket
    @embedNullable Nullable!TicketStatus status; /// dependency: where that ticket stands
}

/// One page of the tickets that match some filters, in the order they fall due.
struct TicketPage
{
    StaffId reader;
    string[] states; /// any of these statuses; none given means all
    string[] tags; /// carrying every one of these
    string project; /// a project reference, or empty for every project
    long limit = 200;
    string cursor; /// `next_cursor` of the page before; it continues only the query it came from
}

struct TicketPageFound
{
    Ticket[] tickets;
    long total; /// how many tickets match, on every page together
    long limit;
    Nullable!string next_cursor; /// null on the last page
    string as_of;
    Nullable!string project; /// "P:slug" when the page was limited to one
    string[] states, tags; /// the filters as applied: sorted, without repeats
}

/// How a ticket came to be signed off.
enum SignoffMode : string
{
    author = "author", /// its assignee vouches for it
    review = "review", /// an approving review round
    legacy = "legacy", /// a reviewer ticked the last open review check
}

/// The evidence recorded with a sign-off.
struct Signoff
{
    SignoffMode mode;
    string reason;
    Json heads = Json.undefined; /// the pull request heads it covers
    Nullable!EventId review_event_id;
    bool assessment; /// the work was an assessment: the pull requests its result cites are not its own, and are left alone

    Json toJson() const
    {
        auto j = Json(["mode": Json(cast(string) mode)]);
        if (reason.length) j["reason"] = reason;
        if (heads.type != Json.Type.undefined) j["heads"] = heads;
        if (!review_event_id.isNull) j["review_event_id"] = review_event_id.get.toJson;
        if (assessment) j["assessment"] = true;
        return j;
    }
}

/// A criterion as one review round checks it.
struct RoundCriterion
{
    string id, text;
    string scope_; /// "company" or "project <slug>"
}

/// Whether a line of progress was recorded, and the event that holds it.
struct Progress
{
    EventId event;
    bool recorded;
}

/// A self-attributed line of progress.
struct StatusUpdate
{
    StaffId by;
    Nullable!SessionId session_id;
    Nullable!TicketId ticket_id;
    string text;
}

/// An item to add to a ticket ("T-12") or a project ("P:slug").
struct AddItem
{
    string on;
    StaffId by;
    ItemKind kind;
    string text;
    TicketId sub_ticket;
    string reason;
}

/// A change to an item; null and empty parts stay as they are.
struct ItemPatch
{
    Nullable!ItemState state;
    string outcome, text, reason;
}

final class Tickets
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// The reviewers on a ticket's review checks (items with a reviewer, not struck).
    StaffId[] reviewersOf(TicketId ticketId)
    {
        return db.all("SELECT DISTINCT reviewer_id r FROM items WHERE owner_type='ticket' AND owner_id=? AND reviewer_id IS NOT NULL AND state<>'struck'", ticketId)
            .map!(x => StaffId(x["r"].get!long)).array;
    }

    /// The worker role a person last sat in.
    package Nullable!Position lastWorkerPosition(StaffId staffId)
    {
        return db.one!Position(`SELECT p.* FROM seats st JOIN positions p ON p.id=st.position_id
            WHERE st.staff_id=? AND p.kind='worker' ORDER BY st.id DESC LIMIT 1`, staffId);
    }

    private void checkTicketRecipient(Staff s, string field)
    {
        auto role = lastWorkerPosition(s.id);
        if (!s.admin_retired_at.isNull || (s.status == StaffStatus.retired && !role.isNull && !role.get.deleted_at.isNull))
            fail("@" ~ s.handle ~ " cannot take new work after retirement. Choose another ticket " ~ field ~ ".");
    }

    package void log(TicketId id, StaffId by, string kind, string body)
    {
        db.run("INSERT INTO ticket_log (ticket_id,author_id,kind,body,created_at) VALUES (?,?,?,?,?)", id, by, kind, excerpt(body, LOG_LINE), now());
        db.run("UPDATE tickets SET updated_at=? WHERE id=?", now(), id);
    }

    /**
     * The project a role binds its agent to by default: the position the session runs under; with no session, the one
     * project all of the agent's current seats share. Several projects, or none, give null (company-wide). Agents only.
     */
    Nullable!ProjectId roleProjectOf(StaffId staffId, SessionId sessionId = SessionId.init)
    {
        if (company.org.staff(staffId).kind != StaffKind.agent) return Nullable!ProjectId.init;
        if (sessionId)
        {
            auto session = db.get("SELECT position_id,staff_id FROM sessions WHERE id=?", sessionId);
            if (session.found && session["staff_id"] == staffId.value)
                return session["position_id"].type == Json.Type.int_ ? company.org.position(PositionId(session["position_id"].get!long)).project_id : Nullable!ProjectId.init;
        }
        Nullable!ProjectId[] projects;
        foreach (position; company.org.seatsOf(staffId))
            if (!projects.canFind(position.project_id)) projects ~= position.project_id;
        return projects.length == 1 ? projects[0] : Nullable!ProjectId.init;
    }

    // The role whose criteria apply to a ticket's work: the one its assignee's latest session on it ran under, else
    // their only seat. Someone seated in several roles with no such session has none: seat order decides nothing.
    private Nullable!Position reviewRoleOf(const Ticket t)
    {
        if (t.assignee_id.isNull) return Nullable!Position.init;
        auto session = db.get("SELECT position_id FROM sessions WHERE staff_id=? AND ticket_id=? AND position_id IS NOT NULL ORDER BY id DESC LIMIT 1",
            t.assignee_id.get, t.id);
        if (session.found) return Nullable!Position(company.org.position(PositionId(session["position_id"].get!long)));
        auto seats = company.org.seatsOf(t.assignee_id.get);
        return seats.length == 1 ? Nullable!Position(seats[0]) : Nullable!Position.init;
    }

    /// The criteria a new review round of this ticket is judged against: the company's, then its project's, then those of the role the work is done in.
    RoundCriterion[] roundCriteriaFor(const Ticket t)
    {
        static Criterion[] parsed(string json)
        {
            return deserializeJson!(Criterion[])(parseJsonString(json));
        }

        RoundCriterion[] criteria;
        auto guidance = db.get("SELECT review_criteria FROM startup_guidance WHERE singleton=1");
        if (guidance.found) criteria = parsed(guidance["review_criteria"].get!string).map!(c => RoundCriterion(c.id, c.text, "company")).array;
        if (!t.project_id.isNull)
        {
            const project = company.projects.get(t.project_id.get);
            criteria ~= parsed(project.review_criteria).map!(c => RoundCriterion(project.slug ~ ":" ~ c.id, c.text, "project " ~ project.slug)).array;
        }
        const role = reviewRoleOf(t);
        if (!role.isNull)
            criteria ~= parsed(role.get.review_criteria).map!(c => RoundCriterion("role:" ~ role.get.slug ~ ":" ~ c.id, c.text, "role " ~ role.get.slug)).array;
        return criteria;
    }

    /// The criteria the next review round will check, as lines for the ticket view. Derived from current settings on every read.
    string[] renderReviewCriteria(Ticket t)
    {
        if (closed(t.status)) return null;
        auto criteria = roundCriteriaFor(t);
        if (!criteria.length) return null;
        return ["Review criteria (" ~ criteria.length.to!string
            ~ "; every review round checks each by id. Self-check them and note evidence or gaps in the result before review_request)"]
            ~ criteria.map!(c => "  - " ~ c.id ~ " (" ~ c.scope_ ~ "): " ~ c.text.replaceAll(ctRegex!`\r?\n`, "\n    ")).array;
    }

    /// A new assignee's notice carries the current criteria, unless a session that has not started on the ticket will be given them in its first prompt.
    private string[StaffId] assignmentCriteriaNotice(Nullable!StaffId previous, Ticket after, string summary)
    {
        if (after.assignee_id.isNull || after.assignee_id == previous) return null;
        if (db.get("SELECT 1 FROM sessions WHERE staff_id=? AND ticket_id=? AND token IS NULL AND status IN ('queued','running','idle')",
            after.assignee_id.get, after.id).found) return null;
        auto criteria = renderReviewCriteria(after);
        return criteria.length ? [after.assignee_id.get: summary ~ "\n" ~ criteria.join("\n")] : null;
    }

    /// File a ticket. Returns its ID.
    TicketId create(CreateTicket p)
    {
        return db.tx({
            Nullable!Template tpl;
            if (p.template_.length)
            {
                tpl = company.projects.templateFor(p.template_);
                if (tpl.isNull) fail("No such ticket template: " ~ p.template_ ~ ". See template_list.");
            }
            const kind = p.kind.get(tpl.isNull ? TicketKind.task : tpl.get.kind), issue = kind == TicketKind.issue;
            Nullable!Ticket parent, origin;
            if (p.parent) parent = get(p.parent);
            if (p.origin_ticket) origin = get(p.origin_ticket);
            // With no project named or inherited, a ticket lands in its filer's role project.
            Nullable!ProjectId projectId;
            if (p.project.length) projectId = company.projects.get(p.project).id;
            else
            {
                if (!parent.isNull) projectId = parent.get.project_id;
                if (projectId.isNull && !origin.isNull) projectId = origin.get.project_id;
                if (projectId.isNull) projectId = roleProjectOf(p.by, p.session ? p.session : p.origin_session);
            }
            // Issues land in the backlog unowned, waiting for triage; everything else is owned by its creator unless told otherwise.
            Nullable!Staff owner, assignee;
            if (p.owner.length) owner = company.org.staff(p.owner);
            else if (!issue) owner = company.org.staff(p.by);
            if (p.assignee.length) assignee = company.org.staff(p.assignee);
            if (!owner.isNull) checkTicketRecipient(owner.get, "owner");
            if (!assignee.isNull) checkTicketRecipient(assignee.get, "assignee");
            if (!p.workdirs.isNull) company.workdirs.checkGrant(p.by, p.session, p.workdirs.get);
            const workdirs = !p.workdirs.isNull ? serializeToJsonString(p.workdirs.get) : !parent.isNull ? parent.get.workdirs : "[]";
            auto id = TicketId(db.insert(`INSERT INTO tickets (kind,project_id,milestone_id,parent_id,template_id,title,label,brief,status,priority,created_by,owner_id,assignee_id,
                origin_ticket_id,origin_session_id,due_at,workdirs,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                kind, projectId, p.milestone ? Nullable!MilestoneId(p.milestone) : parent.isNull ? Nullable!MilestoneId.init : parent.get.milestone_id,
                p.parent ? P(p.parent) : P(null), tpl.isNull ? P(null) : P(tpl.get.id), terse(p.title, LINE, "Ticket title"), ticketLabel(p.label),
                !p.brief.isNull ? p.brief.get : tpl.isNull ? "" : tpl.get.brief,
                issue && assignee.isNull ? TicketStatus.backlog : TicketStatus.open, p.priority, p.by,
                owner.isNull ? P(null) : P(owner.get.id), assignee.isNull ? P(null) : P(assignee.get.id),
                p.origin_ticket ? P(p.origin_ticket) : P(null), p.origin_session ? P(p.origin_session) : P(null), p.due_at,
                workdirs, now(), now()));
            if (p.issue_url.length) company.ticketIssues.link(id, p.by, p.session ? p.session : p.origin_session, p.issue_url);
            foreach (d; p.depends_on) db.run("INSERT OR IGNORE INTO ticket_deps VALUES (?,?)", id, get(d).id);
            auto tags = (tpl.isNull ? null : tpl.get.tags) ~ p.tags;
            if (tags.length) company.tags.set(company.refer(id), tags);
            foreach (it; (tpl.isNull ? null : tpl.get.items) ~ p.items)
                db.run("INSERT INTO items (owner_type,owner_id,kind,text,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
                    "ticket", id, it.kind, terse(it.text, LINE, "Item"), p.by, now(), now());
            auto t = get(id);
            auto name = "T-" ~ id.to!string;
            if (!assignee.isNull) company.workers.revive(assignee.get, "assignment to " ~ name, id);
            // A sub-ticket shows up on its parent as a scope item whose state follows it.
            if (!parent.isNull && !db.get("SELECT 1 FROM items WHERE owner_type='ticket' AND owner_id=? AND sub_ticket_id=?", parent.get.id, id).found)
                db.run("INSERT INTO items (owner_type,owner_id,kind,text,sub_ticket_id,created_by,created_at,updated_at) VALUES ('ticket',?,?,?,?,?,?,?)",
                    parent.get.id, ItemKind.scope_, t.title, id, p.by, now(), now());
            Nullable!StaffId lead;
            if (!projectId.isNull) lead = company.projects.get(projectId.get).lead_id;
            auto summary = (issue ? "Issue" : kind == TicketKind.epic ? "Epic" : "Ticket") ~ " " ~ name ~ ` "` ~ t.title ~ `" filed by @` ~ company.org.staff(p.by).handle
                ~ (t.assignee_id.isNull ? "" : ", assigned to " ~ company.org.handleOf(t.assignee_id))
                ~ (origin.isNull ? "" : " (found while working T-" ~ origin.get.id.to!string ~ ")")
                ~ (parent.isNull ? "" : " (under T-" ~ parent.get.id.to!string ~ ")");
            StaffId[] notify = [t.assignee_id.get(StaffId.init)];
            if (issue) notify ~= [origin.isNull ? StaffId.init : origin.get.owner_id.get(StaffId.init), lead.get(StaffId.init)];
            company.events.emit(Emit(type: "ticket.created", entity: company.refer(id), actor: p.by, tags: tags, project_id: projectId,
                payload: Json(["assignee_id": t.assignee_id.isNull ? Json(null) : t.assignee_id.get.toJson]),
                lazyForManagers: issue && t.assignee_id.isNull && t.owner_id.isNull && company.org.staff(p.by).kind == StaffKind.agent,
                urgent: issue && p.priority == Priority.urgent, delivery: Delivery.batched, notify: notify,
                noticeBodyFor: assignmentCriteriaNotice(Nullable!StaffId.init, t, summary), summary: summary));
            return id;
        });
    }

    /// Change a ticket. Returns a line saying what changed.
    string update(TicketId id, StaffId by, TicketPatch patch, Nullable!Signoff signoff = Nullable!Signoff.init, SessionId session = SessionId.init)
    {
        return apply(id, by, patch, signoff, Json.undefined, Json.undefined, session);
    }

    /**
     * Apply a change to a ticket. `by` is zero when the system acts (a verified merge or a CI result), in which case
     * `forge` or `ci` carries the evidence recorded with the transition. Both are kept as the forge reports them.
     */
    package string apply(TicketId id, StaffId by, TicketPatch patch, Nullable!Signoff signoff = Nullable!Signoff.init, Json forge = Json.undefined,
        Json ci = Json.undefined, SessionId session = SessionId.init)
    {
        return db.tx({
            auto before = get(id);
            auto name = "T-" ~ id.to!string;
            string[] changes;
            const manager = by && company.org.canManage(company.org.staff(by));
            bool given(Nullable!string v)
            {
                return !v.isNull && v.get.length > 0;
            }

            Nullable!StaffId newAssignee;
            if (given(patch.assignee)) newAssignee = company.org.staff(patch.assignee.get).id;
            // Who leads an epic carries the right to spawn workers for its sub-tickets, so only a manager may change it.
            const leadChange = (!patch.kind.isNull && patch.kind.get != before.kind && (patch.kind.get == TicketKind.epic || before.kind == TicketKind.epic))
                || (before.kind == TicketKind.epic && ((given(patch.owner) && company.org.staff(patch.owner.get).id != before.owner_id.get(StaffId.init))
                    || (!patch.assignee.isNull && newAssignee != before.assignee_id)));
            if (leadChange && !manager)
                fail("Only a manager can change an epic's owner, assignee or kind: its lead may spawn workers for its sub-tickets. Ask "
                    ~ (before.owner_id.isNull ? "your manager" : company.org.handleOf(before.owner_id)) ~ ".");
            void set(T)(string column, T value)
            {
                db.run("UPDATE tickets SET " ~ column ~ "=?, updated_at=? WHERE id=?", value, now(), id);
            }

            // Quiet progress reaches explicit subscribers only; loud changes also notify the people on the ticket.
            auto type = "ticket.progress";
            bool loud, urgent;
            void substantial(string eventType = "ticket.updated")
            {
                loud = true;
                type = eventType;
            }

            if (!patch.now.isNull && patch.now.get != before.now)
            {
                set("now", patch.now.get.length ? terse(patch.now.get, LINE, "now") : "");
                changes ~= "now: " ~ patch.now.get;
            }
            if (given(patch.title) && patch.title.get != before.title)
            {
                set("title", terse(patch.title.get, LINE, "Ticket title"));
                changes ~= "retitled";
            }
            if (!patch.label.isNull)
            {
                auto label = ticketLabel(patch.label.get);
                if (label != before.label)
                {
                    set("label", label);
                    changes ~= label.isNull ? "label cleared" : "label: " ~ label.get;
                }
            }
            if (!patch.brief.isNull && patch.brief.get != before.brief)
            {
                set("brief", patch.brief.get);
                changes ~= "brief revised";
                substantial();
            }
            if (!patch.kind.isNull && patch.kind.get != before.kind)
            {
                set("kind", patch.kind.get);
                changes ~= before.kind ~ " → " ~ patch.kind.get;
                substantial();
            }
            if (!patch.priority.isNull && patch.priority.get != before.priority)
            {
                set("priority", patch.priority.get);
                changes ~= "priority → " ~ patch.priority.get;
                substantial();
            }
            if (!patch.due_at.isNull && patch.due_at != before.due_at)
            {
                set("due_at", patch.due_at.get.length ? patch.due_at : Nullable!string.init);
                changes ~= "due " ~ (patch.due_at.get.length ? patch.due_at.get : "cleared");
                substantial();
            }
            if (given(patch.project))
            {
                auto project = company.projects.get(patch.project.get);
                if (project.id != before.project_id.get(ProjectId.init))
                {
                    if (patch.issue_url.isNull) company.ticketIssues.checkProject(id, project.id);
                    set("project_id", project.id);
                    changes ~= "project → P:" ~ project.slug;
                }
            }
            if (!patch.issue_url.isNull)
            {
                if (!by || !company.codeRefs.mayEdit(id, by)) fail("Only the ticket assignee, owner or a manager may edit its GitHub issue link.");
                const linked = company.ticketIssues.link(id, by, session, patch.issue_url.get);
                if (linked.length)
                {
                    changes ~= linked;
                    substantial();
                }
            }
            if (!patch.milestone.isNull)
            {
                set("milestone_id", patch.milestone.get ? patch.milestone : Nullable!MilestoneId.init);
                changes ~= patch.milestone.get ? "milestone → M-" ~ patch.milestone.get.to!string : "milestone cleared";
            }
            if (!patch.workdirs.isNull)
            {
                company.workdirs.checkGrant(by, session, patch.workdirs.get, deserializeJson!(string[])(parseJsonString(before.workdirs)));
                set("workdirs", serializeToJsonString(patch.workdirs.get));
                changes ~= "workdirs updated";
            }
            if (!patch.tags.isNull)
            {
                company.tags.set(company.refer(id), patch.tags.get);
                changes ~= "tags: " ~ patch.tags.get.join(", ");
            }
            foreach (d; patch.add_depends_on)
            {
                db.run("INSERT OR IGNORE INTO ticket_deps VALUES (?,?)", id, get(d).id);
                changes ~= "depends on T-" ~ d.to!string;
            }
            if (!patch.result.isNull && patch.result != before.result)
            {
                set("result", patch.result.get);
                changes ~= "result: " ~ excerpt(patch.result.get, 200);
                substantial();
                company.pullMerges.resultChanged(id, patch.result.get);
            }
            if (given(patch.owner))
            {
                auto owner = company.org.staff(patch.owner.get);
                if (owner.id != before.owner_id.get(StaffId.init))
                {
                    checkTicketRecipient(owner, "owner");
                    set("owner_id", owner.id);
                    changes ~= "owner → @" ~ owner.handle;
                    substantial("ticket.assigned");
                }
            }
            if (!patch.assignee.isNull && newAssignee != before.assignee_id)
            {
                if (!newAssignee.isNull)
                {
                    auto assignee = company.org.staff(newAssignee.get);
                    checkTicketRecipient(assignee, "assignee");
                    company.workers.revive(assignee, "assignment to " ~ name, id);
                    changes ~= "assigned to @" ~ assignee.handle;
                }
                else changes ~= "unassigned";
                set("assignee_id", newAssignee);
                substantial("ticket.assigned");
            }
            // A closed ticket stays closed: a late status from the assignee, who cannot know it was closed, is dropped and the rest of the update applies.
            string dropped;
            auto requested = patch.status;
            if (!requested.isNull && requested.get != before.status && closed(before.status) && by != before.owner_id.get(StaffId.init) && !manager)
            {
                dropped = "status unchanged: " ~ name ~ " is already signed off; ask the owner to reopen it";
                requested.nullify;
            }
            if (!requested.isNull && requested.get != before.status)
            {
                const status = requested.get;
                if (status == TicketStatus.signedOff && signoff.isNull) fail("Use ticket_sign_off or submit an approving review.");
                if (status == TicketStatus.review || status == TicketStatus.signedOff || status == TicketStatus.done)
                {
                    // Completion is proven against the checklist: nothing may still be open. A review check is the one item
                    // a ticket may carry into "review", since the reviewer ticks it there; it still blocks "done".
                    auto open = itemsOf(company.refer(id)).filter!(i => i.state == ItemState.open && !(status == TicketStatus.review && !i.reviewer_id.isNull)).array;
                    if (open.length)
                        fail(name ~ " cannot move to " ~ status ~ " with open items: " ~ open.map!(i => "#" ~ i.id.to!string ~ " " ~ i.text).join("; ")
                            ~ ". Mark each done (with its outcome) or strike it (with the reason).");
                }
                if (status == TicketStatus.done && forge.type != Json.Type.object && (!by || (by != before.owner_id.get(StaffId.init) && !manager)))
                    fail("Only the owner or a manager records completion. Use review_request or ticket_sign_off to hand off your work.");
                set("status", status);
                db.run("UPDATE ticket_forge_issues SET synced_status=NULL, due_at=0 WHERE ticket_id=?", id);
                auto actor = by ? P(by) : P(null);
                const ciFailed = ci.type == Json.Type.object && ci["state"] == "fail";
                if (status != TicketStatus.review && status != TicketStatus.signedOff && !closed(status) && !ciFailed)
                {
                    db.run("UPDATE review_rounds SET superseded_at=? WHERE ticket_id=? AND superseded_at IS NULL", now(), id);
                    foreach (r; db.all("SELECT DISTINCT item_id FROM review_rounds WHERE ticket_id=?", id))
                        db.run("UPDATE items SET state='open', outcome=NULL, updated_by=?, updated_at=?, landing_approval_id=NULL WHERE id=? AND state<>'struck'",
                            actor, now(), r["item_id"]);
                }
                db.run("UPDATE tickets SET closed_at=? WHERE id=?", closed(status) ? P(now()) : P(null), id);
                // The assignee starting work needs no action from anyone: quiet (subscribers only).
                const quietStart = status == TicketStatus.inProgress && (before.status == TicketStatus.open || before.status == TicketStatus.backlog) && by == before.assignee_id.get(StaffId.init);
                changes ~= before.status ~ " → " ~ status;
                if (!quietStart) loud = true;
                type = status == TicketStatus.signedOff ? "ticket.signed_off" : status == TicketStatus.done ? "ticket.landed" : "ticket.status";
                urgent = status == TicketStatus.blocked && get(id).priority == Priority.urgent;
                // Items elsewhere that were farmed out to this ticket follow its state.
                auto result = get(id).result;
                auto outcome = result.get("").length ? P(excerpt(result.get, LINE)) : P(null);
                if (status == TicketStatus.done)
                    db.run("UPDATE items SET state='done', outcome=COALESCE(?,outcome), updated_by=?, updated_at=? WHERE sub_ticket_id=? AND state='open'", outcome, actor, now(), id);
                else if (status == TicketStatus.cancelled)
                    db.run("UPDATE items SET state='struck', outcome=COALESCE(?, 'sub-ticket cancelled'), updated_by=?, updated_at=? WHERE sub_ticket_id=? AND state='open'", outcome, actor, now(), id);
                else db.run("UPDATE items SET state='open', updated_by=?, updated_at=? WHERE sub_ticket_id=? AND state<>'open'", actor, now(), id);
            }
            if (!changes.length) return dropped.length ? dropped : "No changes";
            auto body = changes.join("; ");
            auto logged = changes.filter!(c => !c.startsWith("now:")).array;
            if (by && logged.length) log(id, by, "change", logged.join("; "));
            auto after = get(id);
            Nullable!Ticket parent;
            if (!after.parent_id.isNull) parent = get(after.parent_id.get);
            const transitioned = before.status != after.status;
            const landed = type == "ticket.landed", signedOff = type == "ticket.signed_off";
            const changedAssignment = before.assignee_id != after.assignee_id;
            const exception = transitioned && (after.status == TicketStatus.blocked || after.status == TicketStatus.cancelled);
            const onlyRoutineFields = patch.title.isNull && patch.label.isNull && patch.brief.isNull && patch.kind.isNull && patch.priority.isNull
                && patch.due_at.isNull && patch.owner.isNull && patch.assignee.isNull && patch.workdirs.isNull && patch.tags.isNull
                && !patch.add_depends_on.length && patch.project.isNull && patch.milestone.isNull && patch.issue_url.isNull;
            const ownRoutine = by && by == before.assignee_id.get(StaffId.init) && onlyRoutineFields && (!transitioned || after.status == TicketStatus.inProgress);
            const substantive = !ownRoutine && (loud || logged.length);
            string summary;
            if (landed) summary = "Landed: " ~ name ~ ` "` ~ after.title ~ `" — ` ~ excerpt(after.result.get("(no result recorded)"), 240);
            else if (signedOff)
                summary = "Signed off: " ~ name ~ ` "` ~ after.title ~ `"`
                    ~ (!signoff.isNull && signoff.get.reason.length ? " — " ~ signoff.get.reason : "");
            else if (ci.type == Json.Type.object && ci["state"] == "fail")
                summary = "CI failed for " ~ name ~ ` "` ~ after.title ~ `". Address the failing checks and resubmit: `
                    ~ ci["checks"].get!(Json[]).filter!(check => check["state"] == "failure").map!(check => check["url"].get!string).join(", ");
            else summary = name ~ ` "` ~ after.title ~ `" — ` ~ (by ? company.org.handleOf(Nullable!StaffId(by)) : "null") ~ ": " ~ body;
            string[StaffId] assigneeBody;
            if (transitioned && after.status == TicketStatus.cancelled)
            {
                foreach (assignee; [before.assignee_id, after.assignee_id])
                    if (!assignee.isNull)
                        assigneeBody[assignee.get] = summary
                            ~ ". Stop work on this ticket. Record what you completed and retain anything others may need. Clean up your ticket workspace safely, then move to other assigned work or call session_end if nothing remains.";
            }
            else assigneeBody = assignmentCriteriaNotice(before.assignee_id, after, summary);
            auto payload = Json.emptyObject;
            if (transitioned)
            {
                payload["from"] = before.status;
                payload["to"] = after.status;
                if (signedOff && !signoff.isNull) payload["signoff"] = signoff.get.toJson;
                if (forge.type == Json.Type.object) payload["forge"] = forge;
                if (ci.type == Json.Type.object) payload["ci"] = ci;
            }
            company.events.emit(Emit(type: type, entity: company.refer(id), actor: by, urgent: urgent, tags: company.tags.of(company.refer(id)), project_id: after.project_id,
                statusTransition: transitioned, delivery: substantive ? Delivery.batched : Delivery.fyi, payload: payload, noticeBodyFor: assigneeBody,
                notify: [
                    substantive ? after.assignee_id.get(StaffId.init) : StaffId.init, changedAssignment ? before.assignee_id.get(StaffId.init) : StaffId.init,
                    exception || signedOff || landed ? after.owner_id.get(StaffId.init) : StaffId.init,
                    transitioned && !parent.isNull ? parent.get.assignee_id.get(StaffId.init) : StaffId.init,
                    exception && !parent.isNull ? parent.get.owner_id.get(StaffId.init) : StaffId.init,
                ],
                nextUp: signedOff ? finishers(after, signoff.get) : null,
                fyiNotify: landed ? landingExperts(after, by) ~ reviewersOf(id) : null, summary: summary));
            // A prerequisite closing, or the explicit blocker clearing, may free work: its assignee is told.
            if (!closed(before.status) && closed(after.status))
            {
                foreach (dependent; db.list!Ticket("SELECT t.* FROM ticket_deps d JOIN tickets t ON t.id=d.ticket_id
                    WHERE d.depends_on=? AND t.status NOT IN ('done','cancelled','blocked') ORDER BY t.id", id))
                    tellUnblocked(dependent, Nullable!Ticket(after));
            }
            else if (before.status == TicketStatus.blocked && after.status != TicketStatus.blocked) tellUnblocked(after, Nullable!Ticket.init);
            return dropped.length ? body ~ "; " ~ dropped : body;
        });
    }

    /// Agents in standing roles whose declared expertise matches a landed ticket's tags hear of it for awareness.
    private StaffId[] landingExperts(Ticket t, StaffId by)
    {
        auto tags = company.tags.of(company.refer(t.id));
        if (!tags.length) return null;
        auto marks = tags.map!(_ => "?").join(",");
        P[] params = [P(company.org.seatMoment)];
        foreach (_; 0 .. 2)
            foreach (tag; tags) params ~= P(tag);
        return db.all(`SELECT DISTINCT s.id FROM staff s JOIN seats st ON st.staff_id=s.id AND (st.until IS NULL OR st.until>?) JOIN positions p ON p.id=st.position_id AND p.kind='standing'
            WHERE s.status<>'retired' AND s.kind='agent' AND (
              EXISTS (SELECT 1 FROM taggings x JOIN tags g ON g.id=x.tag_id WHERE x.entity_type='position' AND x.entity_id=p.id AND g.name IN (` ~ marks ~ `))
              OR EXISTS (SELECT 1 FROM taggings x JOIN tags g ON g.id=x.tag_id WHERE x.entity_type='staff' AND x.entity_id=s.id AND g.name IN (` ~ marks ~ `)))`, params)
            .map!(r => StaffId(r["id"].get!long)).filter!(x => x != by && x != t.owner_id.get(StaffId.init) && x != t.assignee_id.get(StaffId.init)).array;
    }

    /// Record what an agent is doing right now, independent of ticket state and ticket logs. A repeat within a minute is not recorded again.
    Progress statusUpdate(StatusUpdate p)
    {
        return db.tx({
            auto me = company.org.staff(p.by);
            if (me.kind != StaffKind.agent || me.status == StaffStatus.retired) fail("Progress updates require an active agent identity.");
            auto current = company.sessions.active(me.id);
            Nullable!Session session = current;
            if (!p.session_id.isNull) session = company.sessions.get(p.session_id.get);
            if (!session.isNull && (session.get.staff_id != me.id || current.isNull || current.get.id != session.get.id))
                fail("Progress updates require your current active session.");
            // Whitespace is normalised, but controls and bidi formatting that could impersonate another row are refused.
            if (!p.text.matchFirst(ctRegex!`[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\u009f\u202a-\u202e\u2066-\u2069]`).empty)
                fail("Progress text must not contain control characters.");
            auto text = terse(p.text, LOG_LINE, "Progress text");
            bool authorized(Ticket t)
            {
                return t.assignee_id.get(StaffId.init) == me.id && !closed(t.status);
            }

            Nullable!Ticket ticket;
            if (!p.ticket_id.isNull)
            {
                ticket = get(p.ticket_id.get);
                if (!authorized(ticket.get)) fail("Progress ticket must be open and assigned to you.");
            }
            else if (!session.isNull && session.get.ticket_id.get(TicketId.init))
            {
                auto assigned = get(session.get.ticket_id.get);
                if (authorized(assigned)) ticket = assigned;
            }
            auto payload = Json(["text": Json(text), "session": session.isNull ? Json(null) : session.get.id.toJson,
                "ticket": ticket.isNull ? Json(null) : ticket.get.id.toJson]);
            auto previous = db.get(`SELECT id,payload,created_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','-60 seconds') AS recent
                FROM events WHERE type='worker.progress' AND actor_id=? ORDER BY id DESC LIMIT 1`, me.id);
            if (previous.found && previous["recent"] == 1)
            {
                auto old = parseJsonString(previous["payload"].get!string);
                if (old["text"] == payload["text"] && old["session"] == payload["session"] && old["ticket"] == payload["ticket"])
                    return Progress(EventId(previous["id"].get!long), false);
            }
            auto event = company.events.emit(Emit(type: "worker.progress", entity: ticket.isNull ? company.refer(me.id) : company.refer(ticket.get.id),
                actor: me.id, project_id: ticket.isNull ? Nullable!ProjectId.init : ticket.get.project_id,
                tags: ticket.isNull ? null : company.tags.of(company.refer(ticket.get.id)), payload: payload,
                summary: "@" ~ me.handle ~ (ticket.isNull ? "" : " (T-" ~ ticket.get.id.to!string ~ ")") ~ ": " ~ text));
            return Progress(event, true);
        });
    }

    /// Append one terse line to a ticket's log.
    void note(TicketId id, StaffId by, string text)
    {
        auto t = get(id);
        log(id, by, "note", terse(text, LOG_LINE, "Log note"));
        company.events.emit(Emit(type: "ticket.progress", entity: company.refer(id), actor: by, tags: company.tags.of(company.refer(id)), project_id: t.project_id,
            delivery: Delivery.fyi, summary: "T-" ~ id.to!string ~ ` "` ~ t.title ~ `" — @` ~ company.org.staff(by).handle ~ " noted: " ~ text));
    }

    private Ref itemOwner(string on)
    {
        auto r = company.links.resolve(on);
        if (!r.isA(Entity.ticket) && !r.isA(Entity.project)) fail("Items belong to a ticket (T-12) or a project (P:slug)");
        return r;
    }

    /// Add a scope, risk, consideration or check item. Returns its ID.
    ItemId addItem(AddItem p)
    {
        return db.tx({
            auto owner = itemOwner(p.on);
            if (p.sub_ticket) get(p.sub_ticket);
            auto id = ItemId(db.insert("INSERT INTO items (owner_type,owner_id,kind,text,sub_ticket_id,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
                owner.kind, owner.row, p.kind, terse(p.text, LINE, "Item"), p.sub_ticket ? P(p.sub_ticket) : P(null), p.by, now(), now()));
            itemEvent(owner, p.by, "+ " ~ p.kind ~ " #" ~ id.to!string ~ ": " ~ p.text, false, p.reason);
            return id;
        });
    }

    /// Change an item: done = addressed; struck = the assessment was wrong or the path was abandoned (the outcome says why); open = reopened.
    string setItem(ItemId itemId, StaffId by, ItemPatch patch)
    {
        return db.tx({
            auto found_ = db.one!Item("SELECT * FROM items WHERE id=?", itemId);
            auto item = "#" ~ itemId.to!string;
            if (found_.isNull) fail("No such item: " ~ item);
            auto it = found_.get;
            const owner = company.refer(it.owner_type, it.owner_id), onTicket = owner.isA(Entity.ticket);
            const state = patch.state.get(it.state), striking = !patch.state.isNull && state == ItemState.struck, finishing = !patch.state.isNull && state == ItemState.done;
            const ticketOwner = onTicket && get(owner.as!(Entity.ticket)).owner_id.get(StaffId.init) == by;
            if (db.get("SELECT 1 FROM review_rounds WHERE item_id=? LIMIT 1", itemId).found
                && !(striking && (ticketOwner || company.org.canManage(company.org.staff(by))) && patch.reason.length))
                fail("Use review_submit for a structured review verdict. An owner/manager may strike its check with a reason to reroute; use ticket_update for rework.");
            Nullable!string outcome = it.outcome;
            if (patch.outcome.length) outcome = terse(patch.outcome, LINE, "Outcome");
            if (striking && !patch.outcome.length)
                fail("Striking an item needs an outcome: one line saying why it turned out wrong or was abandoned, so nobody repeats it.");
            if (!it.sub_ticket_id.isNull && state != it.state)
                fail("Item " ~ item ~ " follows T-" ~ it.sub_ticket_id.get.to!string ~ "; change that ticket's status instead.");
            if (finishing && it.kind == ItemKind.check && !patch.outcome.length)
                fail("Checking off a checklist item needs an outcome: one line of proof (what you ran, saw or verified).");
            const text = patch.text.length ? terse(patch.text, LINE, "Item") : it.text;
            db.run("UPDATE items SET text=?, state=?, outcome=?, updated_by=?, updated_at=?, landing_approval_id=NULL WHERE id=?", text, state, outcome, by, now(), itemId);
            const mark = state == ItemState.done ? "✓" : state == ItemState.struck ? "✗" : "○";
            const newlyStruck = state == ItemState.struck && it.state != ItemState.struck;
            string added;
            // Work may already carry traces of a struck item. Once a ticket is under way, striking adds a
            // completion check so its removal from the deliverable is proven before sign-off.
            if (newlyStruck && onTicket && it.kind != ItemKind.check && [TicketStatus.inProgress, TicketStatus.blocked, TicketStatus.review].canFind(get(owner.as!(Entity.ticket)).status))
            {
                auto checkId = ItemId(db.insert("INSERT INTO items (owner_type,owner_id,kind,text,created_by,created_at,updated_at) VALUES ('ticket',?,'check',?,?,?,?)",
                    it.owner_id, excerpt("Nothing of struck " ~ item ~ " remains in the deliverable: " ~ text, LINE - 1), by, now(), now()));
                added = " (added check #" ~ checkId.to!string ~ " to prove its removal)";
            }
            // A reviewer setting its own review check gives its verdict: the outcome is the reason.
            const reviewer = it.reviewer_id.get(StaffId.init) == by;
            auto reason = patch.reason.length ? patch.reason : reviewer ? outcome.get("review verdict") : newlyStruck ? outcome.get("") : "";
            itemEvent(owner, by,
                mark ~ " " ~ it.kind ~ " " ~ item ~ ": " ~ text ~ (outcome.get("").length ? " — " ~ outcome.get : "") ~ added, newlyStruck, reason);
            if (onTicket && reviewer && state == ItemState.done && get(owner.as!(Entity.ticket)).status == TicketStatus.review
                && !itemsOf(owner).any!(i => i.state == ItemState.open))
            {
                TicketPatch done;
                done.status = TicketStatus.signedOff;
                update(owner.as!(Entity.ticket), by, done, Nullable!Signoff(Signoff(SignoffMode.legacy, outcome.get(""))));
            }
            return mark ~ " " ~ item ~ " " ~ state ~ added;
        });
    }

    private void itemEvent(Ref owner, StaffId by, string line, bool struck = false, string reason = null)
    {
        if (owner.isA(Entity.ticket))
        {
            auto t = get(owner.as!(Entity.ticket));
            auto name = "T-" ~ t.id.to!string;
            // Changing the items of a ticket someone else is working redirects their work: it must say why.
            const revised = by != t.assignee_id.get(StaffId.init);
            if (!t.assignee_id.isNull && revised)
            {
                if (!reason.length)
                    fail(name ~ " is being worked by " ~ company.org.handleOf(t.assignee_id)
                        ~ ". Give a short reason for this change so they understand it (and can push back if it does not hold up).");
                auto why = terse(reason, LINE, "Reason");
                if (!line.canFind(why)) line ~= " (why: " ~ why ~ ")";
            }
            log(t.id, by, "change", line);
            // The assignee ticking through their own items is quiet progress. An edit by anyone else changes the
            // assignee's brief under them, so it is delivered to them.
            company.events.emit(Emit(type: revised ? "ticket.revised" : struck ? "ticket.misdirection" : "ticket.progress", entity: owner, actor: by,
                tags: company.tags.of(company.refer(t.id)), project_id: t.project_id, delivery: revised || struck ? Delivery.batched : Delivery.fyi,
                notify: revised ? [t.assignee_id.get(StaffId.init)] : struck ? [t.owner_id.get(StaffId.init)] : null,
                summary: name ~ ` "` ~ t.title ~ `" — @` ~ company.org.staff(by).handle ~ (revised ? " revised the ticket" : "") ~ ": " ~ line
                    ~ (revised && !t.assignee_id.isNull
                        ? " — re-read it with ticket_get and adjust your work. If the change does not make sense to you, say so in a conversation with them before acting on it."
                        : "")));
        }
        else
        {
            auto p = company.projects.get(owner.as!(Entity.project));
            db.run("UPDATE projects SET updated_at=? WHERE id=?", now(), p.id);
            company.events.emit(Emit(type: "project.progress", entity: owner, actor: by, project_id: Nullable!ProjectId(p.id),
                notify: struck || by != p.lead_id.get(StaffId.init) ? [p.lead_id.get(StaffId.init)] : null,
                summary: "P:" ~ p.slug ~ " — @" ~ company.org.staff(by).handle ~ ": " ~ line));
        }
    }

    Item[] itemsOf(Ref owner)
    {
        return db.list!Item("SELECT * FROM items WHERE owner_type=? AND owner_id=? ORDER BY id", owner.kind, owner.row);
    }

    /// The items of a ticket or project as lines, grouped by kind with a done/total count.
    string[] renderItems(Ref owner)
    {
        auto items = itemsOf(owner);
        string[] lines;
        foreach (kind; [EnumMembers!ItemKind])
        {
            auto group = items.filter!(i => i.kind == kind).array;
            if (!group.length) continue;
            lines ~= ["scope": "Scope", "risk": "Risks", "consideration": "Considerations", "check": "Checklist"][kind] ~ " ("
                ~ group.filter!(i => i.state == ItemState.done).array.length.to!string ~ "/" ~ group.filter!(i => i.state != ItemState.struck).array.length.to!string ~ ")";
            foreach (i; group)
            {
                string farmed;
                if (!i.sub_ticket_id.isNull)
                {
                    auto sub = get(i.sub_ticket_id.get);
                    farmed = " → T-" ~ sub.id.to!string ~ " (" ~ sub.status ~ (sub.assignee_id.isNull ? "" : ", " ~ company.org.handleOf(sub.assignee_id)) ~ ")";
                }
                auto tail = i.outcome.get("").length ? " — " ~ i.outcome.get : "";
                auto item = "#" ~ i.id.to!string ~ " ";
                lines ~= i.state == ItemState.struck ? "  [~] " ~ item ~ "~~" ~ i.text ~ "~~" ~ farmed ~ tail
                    : "  [" ~ (i.state == ItemState.done ? "x" : " ") ~ "] " ~ item ~ i.text ~ farmed ~ tail;
            }
        }
        return lines;
    }

    /// The tickets this one waits for.
    Ticket[] dependencies(TicketId id)
    {
        return db.list!Ticket("SELECT t.* FROM ticket_deps d JOIN tickets t ON t.id=d.depends_on WHERE d.ticket_id=? ORDER BY t.id", id);
    }

    /**
     * What keeps a ticket from moving: its own "blocked" status, and every prerequisite still open. A
     * closed ticket is blocked by nothing.
     */
    Blocker[] blockers(const Ticket t)
    {
        Blocker[] found;
        if (closed(t.status)) return found;
        if (t.status == TicketStatus.blocked) found ~= Blocker(kind: BlockerKind.explicit, reason: Nullable!string(t.now.length ? t.now : "Explicitly marked blocked"));
        foreach (d; dependencies(t.id))
            if (!closed(d.status)) found ~= Blocker(kind: BlockerKind.dependency, ref_: Nullable!string("T-" ~ d.id.to!string), title: Nullable!string(d.title), status: Nullable!TicketStatus(d.status));
        return found;
    }

    /**
     * Whose step a sign-off is. With a pull request to merge it is that of whoever is recorded as merging in the ticket's
     * project: nothing else says who does, so with none recorded, or one who may not merge, it is nobody's in particular and all
     * are told as usual. With none it is the owner's, who closes the ticket.
     */
    private StaffId[] finishers(const Ticket t, const Signoff signoff)
    {
        StaffId[] next;
        if (!company.reviews.leavesPull(t, signoff)) next ~= t.owner_id.get(StaffId.init);
        else if (!t.project_id.isNull)
        {
            const merger = company.projects.get(t.project_id.get).merger_id;
            if (!merger.isNull && company.org.mayMerge(company.org.staff(merger.get))) next ~= merger.get;
        }
        // An owner who is also the assignee hears of a verdict only through this.
        if (signoff.mode == SignoffMode.review && t.assignee_id == t.owner_id) next ~= t.owner_id.get(StaffId.init);
        return next;
    }

    private void tellUnblocked(const Ticket t, Nullable!Ticket prerequisite)
    {
        if (closed(t.status) || blockers(t).length) return;
        const reason = prerequisite.isNull ? "the explicit blocker cleared"
            : "T-" ~ prerequisite.get.id.to!string ~ (prerequisite.get.status == TicketStatus.done ? " completed" : " was cancelled");
        auto payload = Json.emptyObject;
        if (!prerequisite.isNull)
        {
            payload["prerequisite_id"] = prerequisite.get.id.toJson;
            payload["prerequisite_status"] = prerequisite.get.status;
        }
        company.events.emit(Emit(type: "ticket.unblocked", entity: company.refer(t.id), nextUp: [t.assignee_id.get(StaffId.init)], project_id: t.project_id,
            tags: company.tags.of(company.refer(t.id)), delivery: Delivery.batched, payload: payload,
            summary: "T-" ~ t.id.to!string ~ ` "` ~ t.title ~ `" is unblocked because ` ~ reason ~ "."));
    }

    /// One-line ticket summary.
    string ticketLine(Ticket t)
    {
        const waiting = t.status != TicketStatus.blocked && blockers(t).length > 0;
        auto bits = [cast(string) t.status, waiting ? "blocked by dependencies" : "", t.priority != Priority.normal ? cast(string) t.priority : "", t.assignee_id.isNull ? "unassigned" : company.org.handleOf(t.assignee_id),
            t.due_at.get("").length ? "due " ~ day(t.due_at) : ""].filter!(b => b.length).join(" · ");
        return "T-" ~ t.id.to!string ~ " [" ~ t.kind ~ "] " ~ t.title ~ (t.label.get("").length ? " (" ~ t.label.get ~ ")" : "") ~ " — " ~ bits
            ~ (t.now.length ? " — now: " ~ t.now : "");
    }

    /**
     * A ticket at a glance, as text: its header, where it stands, its items, what blocks it, its review, links,
     * result and the last `logLines` lines of its log.
     */
    string render(TicketId id, long logLines = 8, bool withBrief = true)
    {
        const t = get(id);
        const self = company.refer(id);
        string[] o = ["T-" ~ id.to!string ~ " [" ~ cast(string) t.kind ~ "] " ~ t.title];
        const tags = company.tags.of(self);
        o ~= [cast(string) t.status ~ " · " ~ cast(string) t.priority, t.label.get("").length ? `label "` ~ t.label.get ~ `"` : "no label",
            "assignee " ~ (t.assignee_id.isNull ? "none" : company.org.handleOf(t.assignee_id)), "owner " ~ (t.owner_id.isNull ? "none" : company.org.handleOf(t.owner_id)),
            t.project_id.isNull ? "" : "P:" ~ company.projects.get(t.project_id.get).slug ~ (t.milestone_id.isNull ? "" : " M-" ~ t.milestone_id.get.to!string),
            t.parent_id.isNull ? "" : "under T-" ~ t.parent_id.get.to!string, t.due_at.isNull ? "" : "due " ~ day(t.due_at),
            tags.length ? "#" ~ tags.join(" #") : ""].filter!(part => part.length).join(" · ");
        o ~= "Now: " ~ (t.now.length ? t.now : "(not set)");
        if (!t.origin_ticket_id.isNull) o ~= "Found while working T-" ~ t.origin_ticket_id.get.to!string;
        if (withBrief && t.brief.length) o ~= "Brief:" ~ t.brief.split("\n").map!(l => "  " ~ l).array;
        o ~= renderItems(self);
        o ~= renderReviewCriteria(t);
        auto waiting = blockers(t);
        if (waiting.length)
            o ~= "Blocked by:" ~ waiting.map!(b => b.kind == BlockerKind.explicit ? "  Explicit blocker — " ~ b.reason.get
                    : "  " ~ b.ref_.get ~ ` "` ~ b.title.get ~ `" (` ~ cast(string) b.status.get ~ ")").array;
        auto deps = dependencies(id);
        if (deps.length) o ~= "Depends on: " ~ deps.map!(d => "T-" ~ d.id.to!string ~ " (" ~ cast(string) d.status ~ ")").join(", ");
        auto workdirs = deserializeJson!(string[])(parseJsonString(t.workdirs));
        if (workdirs.length) o ~= "Workdirs: " ~ workdirs.join(", ");
        auto signed = company.reviews.signOff(id);
        if (!signed.isNull)
        {
            const s = signed.get;
            o ~= "Signed off: " ~ s.by ~ " · " ~ s.at ~ " · " ~ (s.mode == "author" ? "independent review skipped" : "independent approval")
                ~ (s.reason.get("").length ? " — " ~ s.reason.get : "");
            foreach (h; s.heads.get(null)) o ~= "  " ~ h.pr ~ " @ " ~ h.head;
        }
        if (company.reviews.any(id))
        {
            const r = company.reviews.get(id);
            o ~= "Review: round " ~ r.round.to!string ~ (r.superseded ? " (superseded)" : "") ~ ", " ~ r.reviewer ~ ", source " ~ r.source_id ~ "; review_get(ticket=T-"
                ~ id.to!string ~ ", round=" ~ r.round.to!string ~ ")";
            o ~= r.result.isNull ? "Review verdict pending." : r.outcome;
            if (!r.signoff_status.isNull) o ~= r.signoff_status.get;
        }
        auto links = company.links.of(self);
        if (links.length) o ~= "Linked: " ~ links.join("; ");
        if (t.result.get("").length) o ~= "Result: " ~ t.result.get;

        static struct Proof
        {
            long id, exit_code, vault_id, original_bytes, retained_bytes;
            string command;
            StaffId staff_id;
            Nullable!SessionId session_id;
            Nullable!ItemId item_id;
        }

        auto proofs = db.list!Proof("SELECT * FROM command_results WHERE ticket_id=? ORDER BY id DESC", id);
        if (proofs.length)
            o ~= "Command results (read with command_result_view):" ~ proofs.map!(r => "  R-" ~ r.id.to!string ~ ": " ~ r.command ~ " · exit " ~ r.exit_code.to!string ~ " · "
                    ~ company.org.handleOf(Nullable!StaffId(r.staff_id)) ~ (r.session_id.isNull ? "" : " S-" ~ r.session_id.get.to!string)
                    ~ (r.item_id.isNull ? "" : " · proves #" ~ r.item_id.get.to!string) ~ " · V-" ~ r.vault_id.to!string
                    ~ (r.original_bytes > r.retained_bytes ? " (head/tail retained)" : "")).array;
        auto issue = db.get("SELECT issue_url FROM ticket_forge_issues WHERE ticket_id=?", id);
        if (issue.found) o ~= "GitHub issue: " ~ issue["issue_url"].get!string;
        const code = company.codeRefs.text(id);
        if (code.length) o ~= code;
        const total = db.get("SELECT COUNT(*) n FROM ticket_log WHERE ticket_id=?", id)["n"].get!long;
        if (logLines > 0 && total)
        {
            import std.algorithm : reverse;

            o ~= "Log (" ~ min(logLines, total).to!string ~ " of " ~ total.to!string ~ ")";
            auto lines = db.all("SELECT s.handle, l.created_at, l.body FROM ticket_log l JOIN staff s ON s.id=l.author_id WHERE ticket_id=? ORDER BY l.id DESC LIMIT ?", id, logLines);
            lines.reverse();
            foreach (l; lines)
                o ~= "  " ~ l["created_at"].get!string[5 .. 16].replaceAll(ctRegex!`T`, " ") ~ " @" ~ l["handle"].get!string ~ ": " ~ l["body"].get!string;
        }
        return o.join("\n");
    }

    string[] list(TicketQuery opts)
    {
        return lookup(opts).map!(t => ticketLine(t)).array;
    }

    /// The tickets a query selects, by due date, then priority.
    Ticket[] lookup(TicketQuery opts)
    {
        string[] where = ["1=1"];
        P[] params;
        void add(T)(string clause, T value)
        {
            where ~= clause;
            params ~= P(value);
        }

        if (!opts.status.isNull) add("status=?", opts.status.get);
        if (!opts.kind.isNull) add("kind=?", opts.kind.get);
        if (opts.open_only) where ~= "status NOT IN ('done','cancelled')";
        if (opts.unassigned) where ~= "assignee_id IS NULL";
        if (opts.assignee.length) add("assignee_id=?", company.org.staff(opts.assignee).id);
        if (opts.owner.length) add("owner_id=?", company.org.staff(opts.owner).id);
        if (opts.project.length) add("project_id=?", company.projects.get(opts.project).id);
        if (opts.query.length)
        {
            where ~= "(title LIKE ? OR brief LIKE ?)";
            params ~= [P("%" ~ opts.query ~ "%"), P("%" ~ opts.query ~ "%")];
        }
        if (opts.tags.length) where ~= "id IN " ~ company.tags.taggedIds(Entity.ticket, opts.tags);
        return db.list!Ticket("SELECT * FROM tickets WHERE " ~ where.join(" AND ")
            ~ " ORDER BY due_at IS NULL, due_at, CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, id LIMIT ?", params, opts.limit);
    }

    /// At-a-glance project view: status line, milestones with progress, scope and risk items, open tickets by due date.
    string renderProject(string reference)
    {
        auto p = company.projects.get(reference);
        auto lead = company.org.handleOf(p.lead_id);
        string[] lines = ["P:" ~ p.slug ~ " " ~ p.name ~ " — " ~ p.health ~ (p.status != ProjectStatus.active ? " · " ~ p.status : "") ~ " · lead " ~ (lead.length ? lead : "none")
            ~ (p.merger_id.isNull ? "" : " · merges " ~ company.org.handleOf(p.merger_id))];
        if (p.now.length) lines ~= "Now: " ~ p.now;
        if (p.description.length) lines ~= excerpt(p.description, 400);
        auto milestones = db.list!Milestone("SELECT * FROM milestones WHERE project_id=? ORDER BY due_at IS NULL, due_at, id", p.id);
        if (milestones.length) lines ~= "Milestones";
        foreach (m; milestones)
        {
            auto c = db.get("SELECT COUNT(*) total, COALESCE(SUM(status='done'),0) done FROM tickets WHERE milestone_id=? AND status<>'cancelled'", m.id);
            lines ~= "  " ~ (m.status == MilestoneStatus.done ? "[x]" : m.status == MilestoneStatus.dropped ? "[~]" : "[ ]") ~ " M-" ~ m.id.to!string ~ " " ~ m.title
                ~ (m.due_at.get("").length ? " · due " ~ day(m.due_at.get) : "")
                ~ " · " ~ c["done"].get!long.to!string ~ "/" ~ c["total"].get!long.to!string ~ " tickets done";
        }
        lines ~= renderItems(company.refer(p.id));
        auto counts = db.all("SELECT status, COUNT(*) n FROM tickets WHERE project_id=? GROUP BY status", p.id)
            .map!(c => c["n"].get!long.to!string ~ " " ~ c["status"].get!string).join(", ");
        lines ~= "Tickets: " ~ (counts.length ? counts : "none");
        foreach (t; list(TicketQuery(project: p.slug, open_only: true, limit: 60))) lines ~= "  " ~ t;
        auto links = company.links.of(company.refer(p.id));
        if (links.length) lines ~= "Linked: " ~ links.join("; ");
        return lines.join("\n");
    }

    /// A page of tickets by due date, then priority, then ID.
    TicketPageFound page(TicketPage p)
    {
        import std.algorithm : sort, uniq;
        import std.base64 : Base64URLNoPadding;
        import std.digest.sha : sha256Of, toHexString;
        import headcount.db : isSafeInteger;
        import headcount.wire : fromBase64Url;

        enum RANK = "CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END";
        company.org.staff(p.reader);
        auto states = p.states.dup.sort.uniq.array, tags = p.tags.dup.sort.uniq.array;
        if (states.any!(s => ![EnumMembers!TicketStatus].canFind!(m => m == s))) fail("Unsupported ticket state.");
        if (tags.length > 50 || tags.any!(t => !t.length || t.length > 128 || t.any!(c => c < 0x20))) fail("Invalid ticket tags.");
        if (p.limit < 1 || p.limit > 200) fail("Ticket page limit must be an integer from 1 to 200.");
        Nullable!Project project;
        if (p.project.length) project = company.projects.get(p.project);

        // A cursor names the query it continues, so one carried to another query is refused, not misread.
        const query = sha256Of(serializeToJsonString(Json([
            "states": serializeToJson(states), "tags": serializeToJson(tags), "project": project.isNull ? Json(null) : project.get.id.toJson,
            "limit": Json(p.limit), "reader": p.reader.toJson]))).toHexString.idup;
        string[] where = ["1=1"];
        P[] params;
        if (!project.isNull)
        {
            where ~= "t.project_id=?";
            params ~= P(project.get.id);
        }
        if (states.length)
        {
            where ~= "t.status IN (" ~ states.map!(s => "?").join(",") ~ ")";
            params ~= states.map!(s => P(s)).array;
        }
        foreach (tag; tags)
        {
            where ~= "EXISTS (SELECT 1 FROM taggings g JOIN tags n ON n.id=g.tag_id WHERE g.entity_type='ticket' AND g.entity_id=t.id AND n.name=?)";
            params ~= P(tag);
        }
        TicketPageFound found = {limit: p.limit, as_of: now(), states: states, tags: tags};
        if (!project.isNull) found.project = "P:" ~ project.get.slug;
        found.total = db.get("SELECT COUNT(*) n FROM tickets t WHERE " ~ where.join(" AND "), params)["n"].get!long;

        if (p.cursor.length)
        {
            enum INVALID = "Invalid or obsolete Tickets cursor; refresh results.";
            if (p.cursor.length > 2048) fail(INVALID);
            Json c;
            try c = parseJsonString(cast(string) fromBase64Url(p.cursor));
            catch (Exception) fail(INVALID);
            if (c.type != Json.Type.object || c["v"] != 1 || c["query"] != query || c["after"].type != Json.Type.array || c["after"].length != 4) fail(INVALID);
            auto after = c["after"];
            if (after[0].type != Json.Type.int_ || after[1].type != Json.Type.string || after[2].type != Json.Type.int_ || after[3].type != Json.Type.int_
                || after[0].get!long < 0 || after[0].get!long > 1 || after[2].get!long < 0 || after[2].get!long > 3
                || !isSafeInteger(after[3].get!long) || after[3].get!long < 1) fail(INVALID);
            where ~= "(t.due_at IS NULL, COALESCE(t.due_at,''), " ~ RANK ~ ", t.id) > (?,?,?,?)";
            params ~= [P(after[0]), P(after[1]), P(after[2]), P(after[3])];
        }
        auto rows = db.list!Ticket("SELECT t.* FROM tickets t WHERE " ~ where.join(" AND ") ~ " ORDER BY t.due_at IS NULL, t.due_at, " ~ RANK ~ ", t.id LIMIT ?",
            params, p.limit + 1);
        if (rows.length > p.limit)
        {
            rows = rows[0 .. p.limit];
            const last = rows[$ - 1];
            const rank = last.priority == Priority.urgent ? 0 : last.priority == Priority.high ? 1 : last.priority == Priority.normal ? 2 : 3;
            auto c = Json(["v": Json(1), "query": Json(query),
                "after": Json([Json(last.due_at.isNull ? 1 : 0), Json(last.due_at.get("")), Json(rank), last.id.toJson])]);
            found.next_cursor = cast(string) Base64URLNoPadding.encode(cast(const(ubyte)[]) serializeToJsonString(c));
        }
        found.tickets = rows;
        return found;
    }

    /// A ticket's title and label, for naming it where it is mentioned.
    static struct Title
    {
        TicketId id;
        string title;
        Nullable!string label;
    }

    /// The titles of those of the given tickets that exist, by ID.
    Title[] titles(const TicketId[] ids)
    {
        if (!ids.length) return null;
        return db.list!Title("SELECT id,title,label FROM tickets WHERE id IN (" ~ ids.map!(i => i.to!string).join(",") ~ ") ORDER BY id");
    }

    Ticket get(TicketId id)
    {
        auto t = db.one!Ticket("SELECT * FROM tickets WHERE id=?", id);
        return t.isNull ? fail("No such ticket: T-" ~ id.to!string) : t.get;
    }
}

unittest
{
    import std.algorithm : canFind, map;
    import std.array : array;
    import std.exception : collectExceptionMsg;
    import std.string : startsWith;
    import std.typecons : Nullable;

    import vibe.data.json : Json, parseJsonString;

    import headcount.db : now;
    import headcount.company : Company, testCompany, testPosition;
    import headcount.company.org : Hire;
    import headcount.company.projects : DefineProject, DefineTemplate, SetMilestone, TemplateItem;

    alias S = Nullable!string;
    auto company = testCompany();
    scope (exit) company.db.close();
    auto director = company.testPosition("director", "Director", PositionId.init, "standing", true);
    company.testPosition("coder", "Coder", director, "worker");
    auto manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human, position: "director")).id;
    auto ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder")).id;
    auto bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent, position: "coder")).id;
    company.projects.define(DefineProject(by: manu, slug: "server", name: S("Server")));

    StaffId[] told(string type)
    {
        return company.db.all("SELECT staff_id FROM notices WHERE event_id=(SELECT MAX(id) FROM events WHERE type=?) ORDER BY id", type)
            .map!(r => StaffId(r["staff_id"].get!long)).array;
    }

    Json last(string type)
    {
        return company.db.get("SELECT summary, payload FROM events WHERE type=? ORDER BY id DESC LIMIT 1", type);
    }

    TicketPatch status(TicketStatus to)
    {
        TicketPatch p;
        p.status = to;
        return p;
    }

    // A ticket takes its template's kind, brief, tags and items; its creator owns it; the assignee is told.
    company.projects.defineTemplate(DefineTemplate(slug: "bug", kind: Nullable!TicketKind(TicketKind.task), brief: S("Fix it"), tags: Nullable!(string[])(["bug"]),
        items: Nullable!(TemplateItem[])([TemplateItem(ItemKind.check, "tests pass")])));
    auto epic = company.tickets.create(CreateTicket(by: manu, title: " Port  the backend ", kind: Nullable!TicketKind(TicketKind.epic), project: "P:server", label: "d port",
        workdirs: Nullable!(string[])(["D:/code"])));
    auto task = company.tickets.create(CreateTicket(by: manu, title: "Port the store", template_: "bug", assignee: "ada", parent: epic, tags: ["dlang"],
        items: [TemplateItem(ItemKind.scope_, "schema")], depends_on: [epic]));
    auto t = company.tickets.get(task);
    assert(t.kind == TicketKind.task && t.brief == "Fix it" && t.status == TicketStatus.open && t.owner_id.get == manu && t.assignee_id.get == ada);
    assert(t.project_id.get == ProjectId(1) && t.workdirs == `["D:/code"]` && company.tickets.get(epic).title == "Port the backend" && company.tickets.get(epic).label.get == "d port");
    assert(company.tags.of(company.refer(task)) == ["bug", "dlang"] && company.tickets.itemsOf(company.refer(task)).map!(i => i.text).array == ["tests pass", "schema"]);
    assert(told("ticket.created") == [ada] && last("ticket.created")["summary"] == `Ticket T-2 "Port the store" filed by @manu, assigned to @ada (under T-1)`);
    assert(parseJsonString(last("ticket.created")["payload"].get!string)["delivery"] == "batched");
    // The sub-ticket shows on its parent as a scope item.
    auto followed = company.tickets.itemsOf(company.refer(epic));
    assert(followed.length == 1 && followed[0].kind == ItemKind.scope_ && followed[0].sub_ticket_id.get == task);
    assert(collectExceptionMsg(company.tickets.create(CreateTicket(by: manu, title: "x", template_: "nope"))) == "No such ticket template: nope. See template_list.");

    // An issue lands in the backlog unowned; its project's lead and the owner of the ticket it was found on hear of it.
    auto issue = company.tickets.create(CreateTicket(by: ada, title: "Flaky test", kind: Nullable!TicketKind(TicketKind.issue), origin_ticket: task, priority: Priority.urgent));
    auto filed = company.tickets.get(issue);
    assert(filed.status == TicketStatus.backlog && filed.owner_id.isNull && filed.project_id.get == ProjectId(1) && told("ticket.created") == [manu]);
    assert(last("ticket.created")["summary"] == `Issue T-3 "Flaky test" filed by @ada (found while working T-2)`);
    assert(parseJsonString(last("ticket.created")["payload"].get!string)["assignee_id"].type == Json.Type.null_);

    // The assignee starting work and noting where it is at is quiet; the line is kept terse.
    assert(company.tickets.update(task, ada, status(TicketStatus.inProgress)) == "open → in_progress" && told("ticket.status").length == 0);
    TicketPatch where;
    where.now = " reading \n db.ts ";
    assert(company.tickets.update(task, ada, where) == "now:  reading \n db.ts " && company.tickets.get(task).now == "reading db.ts");
    assert(company.tickets.update(task, ada, where) == "now:  reading \n db.ts " && company.tickets.update(task, ada, TicketPatch()) == "No changes");
    assert(company.db.get("SELECT COUNT(*) n FROM ticket_log WHERE ticket_id=?", task)["n"] == 1); // `now` is not logged
    assert(parseJsonString(last("ticket.status")["payload"].get!string)["from"] == "open");

    // A substantive change by someone else reaches the assignee; the epic's lead changes only by a manager.
    TicketPatch brief;
    brief.brief = "Port db.ts";
    brief.priority = Priority.high;
    assert(company.tickets.update(task, manu, brief) == "brief revised; priority → high" && told("ticket.updated") == [ada]);
    TicketPatch give;
    give.assignee = "bob";
    assert(collectExceptionMsg(company.tickets.update(epic, ada, give)).startsWith("Only a manager can change an epic's owner, assignee or kind"));
    assert(company.tickets.update(epic, manu, give) == "assigned to @bob" && told("ticket.assigned") == [bob]);

    // Items: someone else's edit needs a reason and is delivered; a struck item needs its outcome and adds a removal check.
    assert(collectExceptionMsg(company.tickets.addItem(AddItem(on: "T-2", by: manu, kind: ItemKind.risk, text: "WAL on Windows"))).startsWith("T-2 is being worked by @ada. Give a short reason"));
    auto risk = company.tickets.addItem(AddItem(on: "T-2", by: manu, kind: ItemKind.risk, text: "WAL on Windows", reason: "seen before"));
    assert(told("ticket.revised") == [ada] && last("ticket.revised")["summary"].get!string.canFind("+ risk #4: WAL on Windows (why: seen before) — re-read it"));
    assert(collectExceptionMsg(company.tickets.addItem(AddItem(on: "C-1", by: manu, kind: ItemKind.risk, text: "x"))) == "No such conversation: C-1");
    assert(collectExceptionMsg(company.tickets.setItem(risk, ada, ItemPatch(state: Nullable!ItemState(ItemState.struck)))).startsWith("Striking an item needs an outcome"));
    assert(company.tickets.setItem(risk, ada, ItemPatch(state: Nullable!ItemState(ItemState.struck), outcome: "not a problem with busy retry")) == "✗ #4 struck (added check #5 to prove its removal)");
    assert(told("ticket.misdirection") == [manu]);
    assert(collectExceptionMsg(company.tickets.setItem(ItemId(1), ada, ItemPatch(state: Nullable!ItemState(ItemState.done)))).startsWith("Checking off a checklist item needs an outcome"));
    assert(collectExceptionMsg(company.tickets.setItem(ItemId(3), bob, ItemPatch(state: Nullable!ItemState(ItemState.done)))) == "Item #3 follows T-2; change that ticket's status instead.");
    assert(collectExceptionMsg(company.tickets.setItem(ItemId(99), ada, ItemPatch())) == "No such item: #99");

    // Completion is proven against the checklist; only the owner or a manager records done, and never signed_off by hand.
    assert(collectExceptionMsg(company.tickets.update(task, ada, status(TicketStatus.review))).startsWith("T-2 cannot move to review with open items: #1 tests pass; #2 schema; #5 Nothing of struck #4"));
    assert(company.tickets.setItem(ItemId(2), ada, ItemPatch(state: Nullable!ItemState(ItemState.done))) == "✓ #2 done");
    company.tickets.setItem(ItemId(1), ada, ItemPatch(state: Nullable!ItemState(ItemState.done), outcome: "dub test: 14 modules passed"));
    company.tickets.setItem(ItemId(5), ada, ItemPatch(state: Nullable!ItemState(ItemState.done), outcome: "grep finds nothing"));
    assert(collectExceptionMsg(company.tickets.update(task, ada, status(TicketStatus.signedOff))) == "Use ticket_sign_off or submit an approving review.");
    assert(collectExceptionMsg(company.tickets.update(task, ada, status(TicketStatus.done))).startsWith("Only the owner or a manager records completion."));
    auto lines = company.tickets.renderItems(company.refer(task));
    assert(lines[0] == "Scope (1/1)" && lines[1] == "  [x] #2 schema" && lines[2] == "Risks (0/0)"
        && lines[3] == "  [~] #4 ~~WAL on Windows~~ — not a problem with busy retry" && lines[4] == "Checklist (2/2)");

    // Sign-off with its evidence, then landing: the owner hears of both, the parent's item follows, expertise holders are told for awareness.
    company.testPosition("dlang-expert", "D expert");
    auto cy = company.org.hire(Hire(handle: "cy", kind: StaffKind.agent, position: "dlang-expert")).id;
    company.tags.add(company.refer(company.org.position("dlang-expert").id), ["dlang"]);
    TicketPatch result;
    result.result = "Store ported; see the PR";
    company.tickets.update(task, ada, result);
    assert(company.tickets.update(task, ada, status(TicketStatus.signedOff), Nullable!Signoff(Signoff(SignoffMode.author, "trivial"))) == "in_progress → signed_off");
    assert(told("ticket.signed_off") == [manu, bob] && last("ticket.signed_off")["summary"] == `Signed off: T-2 "Port the store" — trivial`);
    assert(parseJsonString(last("ticket.signed_off")["payload"].get!string)["signoff"]["mode"] == "author");
    assert(company.tickets.update(task, manu, status(TicketStatus.done)) == "signed_off → done" && company.db.get("SELECT closed_at IS NOT NULL c FROM tickets WHERE id=?", task)["c"] == 1);
    assert(told("ticket.landed") == [ada, bob, cy] && last("ticket.landed")["summary"] == `Landed: T-2 "Port the store" — Store ported; see the PR`);
    assert(parseJsonString(last("ticket.landed")["payload"].get!string)["lazyFor"].length == 1);
    auto followedNow = company.tickets.itemsOf(company.refer(epic))[0];
    assert(followedNow.state == ItemState.done && followedNow.outcome.get == "Store ported; see the PR");
    // A late status from the assignee of a closed ticket is dropped; the owner may reopen, and the parent's item reopens with it.
    assert(company.tickets.update(task, ada, status(TicketStatus.inProgress)) == "status unchanged: T-2 is already signed off; ask the owner to reopen it");
    assert(company.tickets.update(task, manu, status(TicketStatus.open)) == "done → open" && company.tickets.itemsOf(company.refer(epic))[0].state == ItemState.open);
    assert(company.tickets.update(task, manu, status(TicketStatus.cancelled)) == "open → cancelled" && company.tickets.itemsOf(company.refer(epic))[0].state == ItemState.struck);
    assert(company.db.get("SELECT body FROM notices WHERE staff_id=? ORDER BY id DESC LIMIT 1", ada)["body"].get!string.canFind("Stop work on this ticket."));

    // Review criteria ride on a new assignee's notice.
    company.db.run(`UPDATE projects SET review_criteria='[{"id":"tests","text":"Tests cover it\nand pass"}]' WHERE slug='server'`);
    company.db.run(`UPDATE positions SET review_criteria='[{"id":"style","text":"Follows the style guide"}]' WHERE slug='coder'`);
    company.tickets.update(issue, manu, give);
    auto notice = company.db.get("SELECT body FROM notices WHERE staff_id=? ORDER BY id DESC LIMIT 1", bob)["body"].get!string;
    assert(notice.canFind("assigned to @bob\nReview criteria (2; every review round") && notice.canFind("\n  - server:tests (project server): Tests cover it\n    and pass\n  - role:coder:style (role coder): Follows the style guide"));

    // Notes, progress lines and lists.
    company.tickets.note(issue, bob, "reproduced on Windows");
    assert(last("ticket.progress")["summary"] == `T-3 "Flaky test" — @bob noted: reproduced on Windows`);
    auto progress = company.tickets.statusUpdate(StatusUpdate(by: bob, ticket_id: Nullable!TicketId(issue), text: "Bisecting"));
    assert(progress.recorded && last("worker.progress")["summary"] == "@bob (T-3): Bisecting");
    assert(company.tickets.statusUpdate(StatusUpdate(by: bob, ticket_id: Nullable!TicketId(issue), text: " Bisecting ")).recorded == false);
    assert(collectExceptionMsg(company.tickets.statusUpdate(StatusUpdate(by: bob, ticket_id: Nullable!TicketId(task), text: "x"))) == "Progress ticket must be open and assigned to you.");
    assert(collectExceptionMsg(company.tickets.statusUpdate(StatusUpdate(by: bob, text: "a\u202eb"))) == "Progress text must not contain control characters.");
    assert(collectExceptionMsg(company.tickets.statusUpdate(StatusUpdate(by: manu, text: "x"))) == "Progress updates require an active agent identity.");
    assert(company.tickets.ticketLine(company.tickets.get(issue)) == "T-3 [issue] Flaky test — backlog · urgent · @bob");
    assert(company.tickets.list(TicketQuery(open_only: true)).length == 2 && company.tickets.lookup(TicketQuery(assignee: "bob", kind: Nullable!TicketKind(TicketKind.epic))).length == 1);
    assert(company.tickets.lookup(TicketQuery(tags: ["dlang"])).length == 1 && company.tickets.lookup(TicketQuery(query: "Flaky", unassigned: true)).length == 0);
    assert(company.tickets.lookup(TicketQuery(project: "server", status: Nullable!TicketStatus(TicketStatus.cancelled), owner: "manu")).length == 1);

    // A role bound to a project gives its agent's tickets that project.
    assert(company.tickets.roleProjectOf(manu).isNull && company.tickets.roleProjectOf(ada).isNull);
    company.db.run("UPDATE positions SET project_id=1 WHERE slug='coder'");
    assert(company.tickets.roleProjectOf(ada).get == ProjectId(1) && company.tickets.get(company.tickets.create(CreateTicket(by: ada, title: "In my project"))).project_id.get == ProjectId(1));

    // The project view gathers its status, milestones, items and open tickets.
    company.projects.setMilestone(SetMilestone(by: manu, project: "server", title: S("Beta"), due_at: S("2027-01-31T00:00:00Z")));
    company.tickets.addItem(AddItem(on: "P:server", by: manu, kind: ItemKind.risk, text: "Windows process pipes"));
    auto view = company.tickets.renderProject("P:server");
    assert(view.startsWith("P:server Server — green · lead @manu\nMilestones\n  [ ] M-1 Beta · due 2027-01-31 · 0/0 tickets done\nRisks (0/1)\n  [ ] #6 Windows process pipes\nTickets: "));
    assert(view.canFind("\n  T-1 [epic] Port the backend (d port) — open · @bob"));
}

unittest
{
    import headcount.company : testCompany;
    import headcount.company.org : Hire;

    // A ticket waits for its open prerequisites, and its assignee hears when the last one closes.
    auto company = testCompany();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    company.org.hire(Hire(handle: "ada", kind: StaffKind.agent));
    const bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent)).id;
    company.db.run("INSERT INTO subscriptions (staff_id,target_type,target,created_at) VALUES (?,'event_type','ticket.unblocked',?)", bob, now());
    const first = company.tickets.create(CreateTicket(by: manu, title: "Lay the pipe"));
    const second = company.tickets.create(CreateTicket(by: manu, title: "Turn it on", assignee: "ada", depends_on: [first], priority: Priority.urgent));
    auto waiting = company.tickets.get(second);
    assert(company.tickets.dependencies(second).length == 1 && company.tickets.blockers(waiting) == [Blocker(kind: BlockerKind.dependency,
        ref_: Nullable!string("T-1"), title: Nullable!string("Lay the pipe"), status: Nullable!TicketStatus(company.tickets.get(first).status))]);
    assert(company.tickets.ticketLine(waiting).canFind(" · blocked by dependencies · "));

    TicketPatch cancel = {status: Nullable!TicketStatus(TicketStatus.cancelled)};
    company.tickets.update(first, manu, cancel);
    assert(!company.tickets.blockers(waiting).length && !company.tickets.ticketLine(waiting).canFind("blocked by"));
    const told = company.db.get("SELECT summary, payload FROM events WHERE type='ticket.unblocked'");
    assert(told["summary"] == `T-2 "Turn it on" is unblocked because T-1 was cancelled.` && told["payload"].get!string.canFind(`"prerequisite_status":"cancelled"`));
    // It goes out at once to the assignee alone, however urgent the ticket is.
    assert(company.db.all("SELECT s.handle, n.urgent FROM notices n JOIN staff s ON s.id=n.staff_id JOIN events e ON e.id=n.event_id WHERE e.type='ticket.unblocked' ORDER BY n.id")
        .map!(n => n["handle"].get!string ~ n["urgent"].get!long.to!string).array == ["ada1", "bob0"]);
    assert(!company.tickets.blockers(company.tickets.get(first)).length); // closed: blocked by nothing
}

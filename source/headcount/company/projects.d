/// Projects, their milestones, and the templates new tickets are started from.
module headcount.company.projects;

import std.algorithm : map;
import std.array : array;
import std.conv : to;
import std.regex : ctRegex, replaceFirst;
import std.typecons : Nullable;

import vibe.data.json : deserializeJson, parseJsonString, serializeToJsonString;
import vibe.data.serialization : ignore;

import headcount.db : DB, now;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.types;

/// A project to create or change. A null leaves that part of an existing project as it is.
struct DefineProject
{
    StaffId by;
    string slug;
    Nullable!string name, description, lead;
    Nullable!string now; /// one line: where the project stands
    Nullable!Health health;
    Nullable!ProjectStatus status;
    Nullable!string merger; /// who merges its pull requests; empty for nobody in particular
}

enum MilestoneStatus : string
{
    open = "open",
    done = "done",
    dropped = "dropped",
}

struct Milestone
{
    MilestoneId id;
    ProjectId project_id;
    string title;
    Nullable!string due_at;
    MilestoneStatus status;
}

/// A milestone to add (no ID) or change.
struct SetMilestone
{
    StaffId by;
    string project;
    MilestoneId id; /// zero adds a milestone
    Nullable!string title;
    Nullable!string due_at; /// an empty date clears it
    Nullable!MilestoneStatus status;
}

/// One scope, risk, consideration or check a template copies onto a new ticket.
struct TemplateItem
{
    ItemKind kind;
    string text;
}

/// A starting point for new tickets of one sort.
struct Template
{
    @ignore TemplateId id;
    string slug, name;
    TicketKind kind;
    string brief;
    string[] tags;
    TemplateItem[] items;
}

/// A ticket template to create or change. A null leaves that part of an existing template as it is.
struct DefineTemplate
{
    string slug;
    Nullable!string name, brief;
    Nullable!TicketKind kind;
    Nullable!(string[]) tags;
    Nullable!(TemplateItem[]) items;
}

final class Projects
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    Project get(ProjectId id)
    {
        auto p = db.one!Project("SELECT * FROM projects WHERE id=?", id);
        return p.isNull ? fail("No such project: " ~ id.to!string) : p.get;
    }

    /// A project by its slug, written bare or as "P:slug".
    Project get(string reference)
    {
        auto p = db.one!Project("SELECT * FROM projects WHERE slug=?", reference.replaceFirst(ctRegex!(`^(p|project):`, "i"), ""));
        return p.isNull ? fail("No such project: " ~ reference) : p.get;
    }

    /**
     * Create a project or change one. Its creator leads it unless someone else is named. A change to its health or
     * to the line saying where it stands is told to its lead, urgently when the health turns red. Only a manager says who
     * merges its pull requests, and only of someone who may; it gives nobody that right.
     */
    Project define(DefineProject p)
    {
        const slug = slugify(p.slug.replaceFirst(ctRegex!(`^(p|project):`, "i"), ""));
        const lead = p.lead.get("").length ? Nullable!StaffId(company.org.staff(p.lead.get).id) : Nullable!StaffId.init;
        Nullable!StaffId merger;
        if (!p.merger.isNull)
        {
            if (!company.org.canManage(company.org.staff(p.by))) fail("Only a manager can say who merges a project's pull requests.");
            if (p.merger.get.length)
            {
                const who = company.org.staff(p.merger.get);
                if (!company.org.mayMerge(who)) fail("@" ~ who.handle ~ " may not merge pull requests: that takes an active manager.");
                merger = who.id;
            }
        }
        const line = p.now.isNull ? p.now : p.now.get.length ? Nullable!string(terse(p.now.get, LINE, "now")) : Nullable!string("");
        auto existing = db.one!Project("SELECT * FROM projects WHERE slug=?", slug);
        if (existing.isNull)
        {
            if (!p.name.get("").length) fail("A new project needs a name");
            db.run("INSERT INTO projects (slug,name,description,lead_id,merger_id,now,health,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
                slug, p.name.get, p.description.get(""), lead.get(p.by), merger, line.get(""), p.health.get(Health.green), now(), now());
            return get(slug);
        }
        const was = existing.get, health = p.health.get(was.health), stands = line.get(was.now);
        if (p.merger.isNull) merger = was.merger_id;
        db.run("UPDATE projects SET name=?, description=?, lead_id=?, merger_id=?, now=?, health=?, status=?, updated_at=? WHERE id=?", p.name.get(was.name),
            p.description.get(was.description), lead.isNull ? was.lead_id : lead, merger, stands, health, p.status.get(was.status), now(), was.id);
        if (health != was.health || stands != was.now)
            company.events.emit(Emit(type: "project.status", entity: company.refer(was.id), actor: p.by, project_id: Nullable!ProjectId(was.id),
                notify: [was.lead_id.get(StaffId.init)], urgent: !p.health.isNull && health == Health.red, summary: "P:" ~ slug ~ " is " ~ health ~ ": " ~ stands));
        return get(slug);
    }

    /// One line per project, active ones first.
    string[] list()
    {
        return db.list!Project("SELECT * FROM projects ORDER BY status<>'active', id").map!((p) {
            const lead = company.org.handleOf(p.lead_id);
            return "P:" ~ p.slug ~ " " ~ p.name ~ " — " ~ p.health ~ " · " ~ p.status ~ " · lead " ~ (lead.length ? lead : "none") ~ (p.now.length ? " · " ~ p.now : "");
        }).array;
    }

    /// Add a milestone to a project, or change one of its milestones. Returns a line saying what happened.
    string setMilestone(SetMilestone p)
    {
        const project = get(p.project);
        if (!p.id)
        {
            const id = MilestoneId(db.insert("INSERT INTO milestones (project_id,title,due_at,created_at) VALUES (?,?,?,?)",
                project.id, terse(p.title.get(""), LINE, "Milestone title"), p.due_at, now()));
            return "M-" ~ id.to!string ~ " added to P:" ~ project.slug;
        }
        const name = "M-" ~ p.id.to!string;
        auto stored = db.one!Milestone("SELECT * FROM milestones WHERE id=? AND project_id=?", p.id, project.id);
        if (stored.isNull) fail("P:" ~ project.slug ~ " has no milestone " ~ name);
        auto m = stored.get;
        m.title = p.title.get(m.title);
        m.status = p.status.get(m.status);
        if (!p.due_at.isNull) m.due_at = p.due_at.get.length ? p.due_at : Nullable!string.init;
        db.run("UPDATE milestones SET title=?, due_at=?, status=? WHERE id=?", m.title, m.due_at, m.status, m.id);
        company.events.emit(Emit(type: "project.milestone", entity: company.refer(project.id), actor: p.by, project_id: Nullable!ProjectId(project.id),
            notify: [project.lead_id.get(StaffId.init)],
            summary: "P:" ~ project.slug ~ " milestone " ~ name ~ ` "` ~ m.title ~ `": ` ~ m.status ~ (p.due_at.get("").length ? ", due " ~ p.due_at.get : "")));
        return name ~ " updated";
    }

    // ── ticket templates ──

    private static struct TemplateRow
    {
        TemplateId id;
        string slug, name;
        TicketKind kind;
        string brief, tags, items;

        Template toTemplate() const
        {
            return Template(id, slug, name, kind, brief, deserializeJson!(string[])(parseJsonString(tags)), deserializeJson!(TemplateItem[])(parseJsonString(items)));
        }
    }

    /// Create a ticket template or change one. Returns its slug.
    string defineTemplate(DefineTemplate p)
    {
        const slug = slugify(p.slug);
        auto existing = db.one!TemplateRow("SELECT * FROM ticket_templates WHERE slug=?", slug);
        auto t = existing.isNull ? Template(TemplateId.init, slug, slug, TicketKind.task) : existing.get.toTemplate;
        t.name = p.name.get(t.name);
        t.kind = p.kind.get(t.kind);
        t.brief = p.brief.get(t.brief);
        t.tags = p.tags.get(t.tags);
        if (!p.items.isNull) t.items = p.items.get.map!(i => TemplateItem(i.kind, terse(i.text, LINE, "Template item"))).array;
        if (existing.isNull)
            db.run("INSERT INTO ticket_templates (slug,name,kind,brief,tags,items,created_at) VALUES (?,?,?,?,?,?,?)",
                slug, t.name, t.kind, t.brief, serializeToJsonString(t.tags), serializeToJsonString(t.items), now());
        else
            db.run("UPDATE ticket_templates SET name=?, kind=?, brief=?, tags=?, items=? WHERE id=?",
                t.name, t.kind, t.brief, serializeToJsonString(t.tags), serializeToJsonString(t.items), existing.get.id);
        return slug;
    }

    Template[] templates()
    {
        return db.list!TemplateRow("SELECT * FROM ticket_templates ORDER BY slug").map!(t => t.toTemplate).array;
    }

    /// A template by slug; null when there is none.
    Nullable!Template templateFor(string slug)
    {
        auto row = db.one!TemplateRow("SELECT * FROM ticket_templates WHERE slug=?", slug);
        return row.isNull ? Nullable!Template.init : Nullable!Template(row.get.toTemplate);
    }
}

unittest
{
    import std.algorithm : startsWith;
    import std.exception : collectExceptionMsg;
    import std.string : startsWith;
    import std.typecons : Nullable;

    import headcount.company : Company, testCompany;
    import headcount.company.org : Hire;

    alias S = Nullable!string;
    auto company = testCompany();
    scope (exit) company.db.close();
    auto manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    auto ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;

    // A new project needs a name; its creator leads it unless someone else is named.
    assert(collectExceptionMsg(company.projects.define(DefineProject(by: manu, slug: "P:Server"))) == "A new project needs a name");
    auto server = company.projects.define(DefineProject(by: manu, slug: "P:Server", name: S("Server"), now: S(" porting \n to D ")));
    assert(server.slug == "server" && server.lead_id.get == manu && server.now == "porting to D" && server.health == Health.green);
    assert(company.projects.define(DefineProject(by: manu, slug: "web", name: S("Web"), lead: S("@ada"))).lead_id.get == ada);

    // A manager says who merges, of someone who may. It stays through other edits until it is cleared.
    assert(server.merger_id.isNull && company.projects.define(DefineProject(by: manu, slug: "server", merger: S("@manu"))).merger_id.get == manu);
    assert(company.projects.define(DefineProject(by: ada, slug: "server", description: S("The server"))).merger_id.get == manu);
    assert(collectExceptionMsg(company.projects.define(DefineProject(by: ada, slug: "server", merger: S("@ada")))) == "Only a manager can say who merges a project's pull requests.");
    assert(collectExceptionMsg(company.projects.define(DefineProject(by: manu, slug: "server", merger: S("@ada")))) == "@ada may not merge pull requests: that takes an active manager.");
    assert(company.tickets.renderProject("P:server").startsWith("P:server Server — green · lead @manu · merges @manu"));
    assert(company.projects.define(DefineProject(by: manu, slug: "server", merger: S(""))).merger_id.isNull);

    // A change of health or status line tells the lead; other edits do not. Red is urgent.
    company.projects.define(DefineProject(by: manu, slug: "web", description: S("The web client")));
    assert(company.db.get("SELECT COUNT(*) n FROM events WHERE type='project.status'")["n"] == 0);
    auto web = company.projects.define(DefineProject(by: manu, slug: "project:web", health: Nullable!Health(Health.red), now: S("build broken"), status: Nullable!ProjectStatus(ProjectStatus.paused)));
    assert(web.health == Health.red && web.now == "build broken" && web.status == ProjectStatus.paused && web.description == "The web client" && web.lead_id.get == ada);
    auto told = company.db.get("SELECT e.summary, n.staff_id, n.urgent FROM notices n JOIN events e ON e.id=n.event_id WHERE e.type='project.status'");
    assert(told["summary"] == "P:web is red: build broken" && told["staff_id"] == ada.value && told["urgent"] == 1);
    assert(company.projects.list() == ["P:server Server — green · active · lead @manu · porting to D", "P:web Web — red · paused · lead @ada · build broken"]);

    // Milestones are added, then changed by ID within their project.
    assert(company.projects.setMilestone(SetMilestone(by: manu, project: "web", title: S("Beta"), due_at: S("2027-01-31"))) == "M-1 added to P:web");
    assert(collectExceptionMsg(company.projects.setMilestone(SetMilestone(by: manu, project: "web"))) == "Milestone title cannot be empty");
    assert(collectExceptionMsg(company.projects.setMilestone(SetMilestone(by: manu, project: "server", id: MilestoneId(1)))) == "P:server has no milestone M-1");
    assert(company.projects.setMilestone(SetMilestone(by: manu, project: "web", id: MilestoneId(1), status: Nullable!MilestoneStatus(MilestoneStatus.done))) == "M-1 updated");
    auto m = company.db.get("SELECT * FROM milestones WHERE id=1");
    assert(m["status"] == "done" && m["due_at"] == "2027-01-31" && m["title"] == "Beta");
    assert(company.db.get("SELECT summary FROM events WHERE type='project.milestone'")["summary"] == `P:web milestone M-1 "Beta": done`);
    company.projects.setMilestone(SetMilestone(by: manu, project: "web", id: MilestoneId(1), due_at: S("")));
    assert(company.db.get("SELECT due_at IS NULL AS cleared FROM milestones WHERE id=1")["cleared"] == 1);

    // Templates keep what an update does not change.
    assert(company.projects.defineTemplate(DefineTemplate(slug: "Bug Fix", brief: S("Fix it"), tags: Nullable!(string[])(["bug"]),
        items: Nullable!(TemplateItem[])([TemplateItem(ItemKind.check, " tests \n pass ")]))) == "bug-fix");
    assert(company.db.get("SELECT items FROM ticket_templates")["items"] == `[{"kind":"check","text":"tests pass"}]`);
    company.projects.defineTemplate(DefineTemplate(slug: "bug-fix", name: S("Bug fix"), kind: Nullable!TicketKind(TicketKind.issue)));
    auto t = company.projects.templates();
    assert(t.length == 1 && t[0].name == "Bug fix" && t[0].kind == TicketKind.issue && t[0].brief == "Fix it" && t[0].tags == ["bug"]
        && t[0].items == [TemplateItem(ItemKind.check, "tests pass")]);
    assert(collectExceptionMsg(company.projects.defineTemplate(DefineTemplate(slug: "x", items: Nullable!(TemplateItem[])([TemplateItem(ItemKind.check, "")])))) == "Template item cannot be empty");
}

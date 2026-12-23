/**
 * What a session is started with: the instructions written into its home, and the first prompt.
 *
 * Both are filled from templates compiled into the server. A template names its gaps: `{{value key}}` takes
 * a text, `{{include key}}` a rendered part, and `{{include? key}}` a part that may be absent. The company,
 * a project and a role each supply guidance, which may pull in knowledge base articles with a line of
 * `@include(kb:slug)`.
 */
module headcount.company.startup;

import std.algorithm : any, canFind, filter, map, startsWith;
import std.array : array, join, split;
import std.conv : to;
import std.regex : ctRegex, matchFirst, replaceAll;
import std.string : strip, stripRight;
import std.typecons : Nullable;

import headcount.company : Company;
import headcount.company.kb : StartupArticle;
import headcount.company.memories : bounded, MEMORY_FETCH_HINT;
import headcount.company.types;
import headcount.company.workdirs : Workspace;
import headcount.db : found;

/// The first words of a session, by how it came to start.
enum Entry : string
{
    assignment = "assignment",
    brief = "brief",
    handover = "handover",
    review = "review",
    reviewLegacy = "review-legacy",
    revival = "revival",
}

/// A document may not exceed this; nor may one piece of guidance or one included article exceed `MAX_FRAGMENT`.
enum MAX_DOCUMENT = 64 * 1024, MAX_FRAGMENT = 16 * 1024;
enum MAX_INCLUDES = 32, MAX_DEPTH = 5;

private enum TEMPLATES = ["AGENTS", "WORKFLOW", "ROLE-GUIDANCE", "INITIAL-PROMPT", "context/SEAT", "context/PERSONAL", "context/ROLES", "context/PROJECTS",
        "entry/assignment", "entry/brief", "entry/handover", "entry/review", "entry/review-legacy", "entry/revival", "lifecycle/brief", "lifecycle/reviewer",
        "lifecycle/ticket", "testing/reviewer", "testing/ticket"];

private string templateText(string name)
{
    static foreach (known; TEMPLATES)
        if (name == known) return import(known ~ ".md").replaceAll(ctRegex!`\r\n`, "\n").stripRight;
    assert(0, "No startup template " ~ name);
}

/// Fill a template. A gap nothing fills is a fault in the server, except an optional part, which is left out.
string fill(string name, const string[string] values = null, const string[string] slots = null)
{
    return templateText(name).replaceAll!((m) {
        const from = m[1] == "value" ? values : slots;
        if (auto bound = m[2] in from) return *bound;
        if (m[1] == "include?") return "";
        throw new Exception("Unbound startup directive in " ~ name ~ ": " ~ m.hit.idup);
    })(ctRegex!`\{\{(value|include\??) ([\w.:-]+)\}\}`);
}

private string[string] testing(string lifecycle)
{
    return lifecycle == "ticket" || lifecycle == "reviewer" ? ["headcount:testing": fill("testing/" ~ lifecycle)] : null;
}

/// The opening message for one way of starting.
string entry(Entry e, const string[string] values)
{
    return fill("entry/" ~ cast(string) e, values, testing(e == Entry.assignment ? "ticket" : e == Entry.review || e == Entry.reviewLegacy ? "reviewer" : null)).strip;
}

/// A guidance text with the articles it includes written in, and a note of each that could not be.
struct Expansion
{
    private Nullable!StartupArticle delegate(string slug) read;
    StartupArticle[] references; /// every article written in, once
    string[] diagnostics;
    private Nullable!StartupArticle[string] cache;
    private long remaining = MAX_INCLUDES;

    this(Nullable!StartupArticle delegate(string slug) read)
    {
        this.read = read;
    }

    private void note(string problem)
    {
        if (!diagnostics.canFind(problem)) diagnostics ~= problem;
    }

    /// Replace each `@include(kb:slug)` line outside a code fence with the article's text. One that cannot be included is left as "@kb:slug".
    string expand(string body)
    {
        StartupArticle[] used;
        const text = expand(body, null, used);
        foreach (a; used)
            if (!references.any!(r => r.slug == a.slug)) references ~= a;
        return text;
    }

    private string expand(string body, const string[] ancestors, ref StartupArticle[] used)
    {
        if (body.length > MAX_FRAGMENT)
        {
            note("Startup guidance exceeds the fragment limit");
            return "";
        }
        string fence;
        size_t size = body.length;
        string[] lines;
        foreach (line; body.split("\n"))
        {
            auto marker = line.matchFirst(ctRegex!"^ {0,3}(`{3,}|~{3,})(.*)$");
            if (!marker.empty)
            {
                if (!fence.length) fence = marker[1];
                else if (fence[0] == marker[1][0] && marker[1].length >= fence.length && !marker[2].strip.length) fence = null;
                lines ~= line;
                continue;
            }
            auto include = fence.length ? typeof(marker).init : line.matchFirst(ctRegex!`^ {0,3}@include\((kb:[a-z0-9][a-z0-9-]{0,59})\)[ \t\r]*$`);
            if (include.empty)
            {
                lines ~= line;
                continue;
            }
            const slug = include[1].idup;
            if (ancestors.canFind(slug) || ancestors.length >= MAX_DEPTH || remaining-- <= 0)
            {
                note("Include limit or cycle: " ~ slug);
                lines ~= "@" ~ slug;
                continue;
            }
            if (slug !in cache) cache[slug] = read(slug);
            const article = cache[slug];
            if (article.isNull)
            {
                note("Unavailable startup guidance: " ~ slug);
                lines ~= "@" ~ slug;
                continue;
            }
            if (article.get.body.length > MAX_FRAGMENT)
            {
                note("Startup guidance too large: " ~ slug);
                lines ~= "@" ~ slug;
                continue;
            }
            StartupArticle[] nested;
            const expanded = expand(article.get.body, ancestors ~ slug, nested);
            if (size + expanded.length > MAX_FRAGMENT + line.length)
            {
                note("Startup guidance exceeds the document limit: " ~ slug);
                lines ~= "@" ~ slug;
                continue;
            }
            size = size + expanded.length - line.length;
            used ~= cast(StartupArticle) article.get;
            used ~= nested;
            lines ~= expanded;
        }
        return lines.join("\n").strip;
    }
}

/// Guidance someone selected cannot be rendered. Trying again without changing it fails the same way.
class StartupGuidanceError : Exception
{
    this(string msg, string file = __FILE__, size_t line = __LINE__)
    {
        super(msg, file, line);
    }
}

/// What a session is told at its start.
struct Documents
{
    string homeText; /// the instructions file of the session's home
    string taskPrompt; /// the first prompt; empty when only the home text was asked for
    string[] diagnostics;
    bool hasPersonalNotes;
}

/// The task a first prompt carries.
struct Task
{
    string message, startingPoints;
}

final class Startup
{
    private Company company;

    this(Company company)
    {
        this.company = company;
    }

    /**
     * The documents for a session of `staff` in `role`. Null while the company has saved no startup guidance.
     * Guidance that is too large is refused, not dropped: nobody may run without the guidance chosen for them.
     */
    Nullable!Documents documents(const Session session, const Staff staff, Nullable!Position role, Nullable!Task task = Nullable!Task.init)
    {
        const config = company.kb.startupGuidance();
        if (config.isNull) return Nullable!Documents.init;
        Nullable!Ticket ticket;
        if (!session.ticket_id.isNull) ticket = company.tickets.get(session.ticket_id.get);
        // The ticket's project comes first; without one, the role's.
        const projectId = !ticket.isNull && !ticket.get.project_id.isNull ? ticket.get.project_id : role.isNull ? Nullable!ProjectId.init : role.get.project_id;
        Nullable!Project project;
        if (!projectId.isNull) project = company.projects.get(projectId.get);
        const managers = company.org.managersOf(staff).map!(m => "@" ~ m.handle).array;
        string lifecycle;
        if (!ticket.isNull)
            lifecycle = ticket.get.assignee_id == staff.id ? "ticket"
                : company.tickets.itemsOf(company.refer(ticket.get.id)).any!(i => i.reviewer_id == staff.id && i.state != ItemState.struck) ? "reviewer" : null;
        else if (!role.isNull && role.get.kind == PositionKind.worker) lifecycle = "brief";

        auto expansion = Expansion(slug => company.kb.startupArticle(slug));
        const roleText = role.isNull ? "" : role.get.role_prompt.strip;
        const projectText = project.isNull ? "" : project.get.startup_guidance;
        void checkSize(string what, string text)
        {
            if (text.length > MAX_FRAGMENT)
                throw new StartupGuidanceError("Startup guidance for " ~ what ~ " is over " ~ (MAX_FRAGMENT / 1024).to!string ~ " KiB; shorten it before this worker can start");
        }

        checkSize("the company", config.get.company_text);
        checkSize("project " ~ (project.isNull ? "" : project.get.slug), projectText);
        checkSize("role " ~ (role.isNull ? "" : role.get.slug), roleText);

        string[string] parts = ["headcount:workflow": fill("WORKFLOW")];
        if (config.get.company_text.length) parts["company:standards"] = expansion.expand(config.get.company_text);
        if (projectText.length) parts["project:standards"] = expansion.expand(projectText);
        if (roleText.length) parts["headcount:role-guidance"] = fill("ROLE-GUIDANCE", null, ["role:guidance": expansion.expand(roleText)]);
        if (lifecycle.length) parts["headcount:lifecycle"] = fill("lifecycle/" ~ lifecycle, null, testing(lifecycle));
        const guide = fill("AGENTS", [
            "agent.name": staff.name, "agent.handle": staff.handle, "role.title": role.isNull ? "Agent" : role.get.title, "role.summary": role.isNull ? "" : role.get.description,
            "company.label": config.get.company_name.length ? " · Organization: " ~ config.get.company_name : "",
            "project.label": project.isNull ? "" : " · Project: " ~ project.get.name,
            "agent.reporting": managers.length ? "\n\nYou report to " ~ managers.join(", ") ~ "." : "",
        ], parts);
        const provenance = expansion.references.map!(a => a.slug ~ " v" ~ a.version_.to!string).join(", ");
        Documents d;
        d.homeText = guide.strip ~ "\n" ~ (provenance.length ? "\n<!-- Startup KB revisions: " ~ provenance ~ " -->\n" : "");
        if (d.homeText.length > MAX_DOCUMENT)
            throw new StartupGuidanceError("Rendered home instructions exceed the document limit; shorten the company, project or role guidance");
        d.diagnostics = expansion.diagnostics;
        if (task.isNull) return Nullable!Documents(d);

        // Only the index of each memory is shown; a body is read when it is wanted.
        auto full = company.memories.indexFor(staff.id, session.ticket_id.get(TicketId.init), role.isNull ? session.position_id.get(PositionId.init) : role.get.id);
        const memory = bounded(full);
        static string notes(const string[] lines) => lines.map!(l => "- " ~ l).join("\n");
        static string group(string title, string scopeName, const string[] lines) => "**" ~ title ~ "** (`" ~ scopeName ~ "`)\n\n" ~ notes(lines);
        const personal = notes(memory.personal);
        const ofRoles = memory.roles.map!(r => group(r.title, r.slug, r.lines)).join("\n\n");
        const projects = memory.projects.map!(p => group(p.name, "P:" ~ p.slug, p.lines)).join("\n\n");
        const more = full.personal.any!(e => e.more) || full.roles.any!(r => r.entries.any!(e => e.more)) || full.projects.any!(p => p.entries.any!(e => e.more));
        const fetch = [memory.omitted, more ? MEMORY_FETCH_HINT : ""].filter!(t => t.length).join("\n\n");
        string continuity;
        if (personal.length || ofRoles.length || projects.length)
        {
            string[string] seat;
            if (personal.length) seat["headcount:personal-side-context"] = fill("context/PERSONAL", ["context.personal": personal]);
            if (ofRoles.length) seat["headcount:role-side-context"] = fill("context/ROLES", ["context.roles": ofRoles]);
            if (projects.length) seat["headcount:project-side-context"] = fill("context/PROJECTS", ["context.projects": projects]);
            if (fetch.length) seat["headcount:memory-fetch"] = fetch;
            continuity = fill("context/SEAT", null, seat).replaceAll(ctRegex!`\n{3,}`, "\n\n").strip;
        }
        string[string] slots = ["task:entry": task.get.message];
        if (continuity.length) slots["headcount:seat-continuity"] = continuity;
        d.taskPrompt = fill("INITIAL-PROMPT", ["task.discovery": task.get.startingPoints], slots).stripRight;
        d.hasPersonalNotes = personal.length > 0;
        return Nullable!Documents(d);
    }

    /// The role a session acts in: its own, else its agent's first.
    Nullable!Position roleOf(const Session s, const Staff me)
    {
        if (!s.position_id.isNull) return Nullable!Position(company.org.position(s.position_id.get));
        auto seats = company.org.seatsOf(me.id);
        return seats.length ? Nullable!Position(seats[0]) : Nullable!Position.init;
    }

    /**
     * A session's standing guidance, given to its backend as system text: what its startup documents say, who
     * the agent is, and what the host lets it do. Rendered for every turn, so it is current when a session
     * is resumed.
     */
    string guidance(const Session s, const Staff me, const Workspace w)
    {
        import vibe.data.json : serializeToJsonString;

        import headcount.agent : agentBackend, Shell;
        import headcount.company.reviews : REVIEW_POOL;
        import headcount.company.roles : hostCodexSandbox;

        string[] parts;
        auto role = roleOf(s, me);
        auto written = documents(s, me, role);
        if (!written.isNull && written.get.homeText.strip.length) parts ~= written.get.homeText.strip;
        else if (s.import_source.get("").length)
        {
            // A session begun elsewhere has not heard of Headcount from anyone.
            parts ~= "You are working in Headcount. Use its MCP tools to identify your role, record progress and communicate with people.";
            if (!role.isNull && role.get.role_prompt.length) parts ~= role.get.role_prompt;
        }
        if (me.persona.get("").length) parts ~= "## You, specifically\n" ~ me.persona.get;
        const reviewer = company.org.seatsOf(me.id).any!(p => p.slug == REVIEW_POOL) || company.db.get("SELECT 1 FROM items WHERE reviewer_id=? LIMIT 1", me.id).found;
        if (!s.ticket_id.isNull && !reviewer && !role.isNull && role.get.kind == PositionKind.worker)
            parts ~= "You may commit and push your ticket branch and open or update its pull request (fixes, rebases) without asking: use `git push` and `gh pr create --draft`. "
                ~ "Open it as a draft as soon as the branch is pushed; the host marks it ready when its review passes. Record the PR URL in the ticket result. Never push master.";
        if (auto backend = agentBackend(s.runtime.get("claude")))
        {
            const limits = backend.shellNotice(Shell(role.isNull ? Nullable!CodexSandbox.init : role.get.codex_sandbox, hostCodexSandbox()));
            if (limits.length) parts ~= limits;
        }
        const everyone = company.workdirs.shared_;
        if (everyone.length)
            parts ~= "## Shared work directories\nThe operator grants all roles in this host these additional write directories: " ~ serializeToJsonString(everyone)
                ~ ". Existing home and assigned-ticket access remains. These are configured roots, not proof of backend or native-app availability.";
        if (w.roleWorkdirs.length)
            parts ~= "## Role work directories\nThe operator assigned these additional directories to your session's role: " ~ serializeToJsonString(w.roleWorkdirs)
                ~ ". Runtime and tool permissions still apply.";
        if (w.additionalWorkdirs.length)
            parts ~= "## Project, worker and session work directories\n" ~ serializeToJsonString(w.additionalWorkdirs) ~ ". Runtime and tool permissions still apply.";
        return parts.join("\n\n");
    }

    /// What became of one home when the instruction files were backfilled.
    static struct HomeOutcome
    {
        string session; /// the latest session to use the home
        string outcome;
    }

    /**
     * Go through the homes the company's sessions have used and give each that has no instruction files the
     * pair its latest session would be started with. With `apply` false nothing is written. A home in use
     * by a running session is passed over, as is one that is missing; nothing is started or restarted.
     */
    HomeOutcome[] backfillHomes(bool apply)
    {
        import headcount.company.homes : backfill;
        import headcount.db : found;

        auto db = company.db;
        if (company.kb.startupGuidance().isNull) fail("Configure company startup guidance before backfilling homes");
        if (db.context is null) fail("Backfill requires a file-backed company database");
        HomeOutcome[] results;
        foreach (home; db.all("SELECT home_dir, MAX(id) AS id FROM sessions WHERE home_dir IS NOT NULL GROUP BY home_dir ORDER BY id"))
        {
            const dir = home["home_dir"].get!string;
            const name = "S-" ~ home["id"].get!long.to!string;
            try
            {
                results ~= db.tx({
                    if (db.get("SELECT 1 FROM sessions WHERE home_dir=? AND status='running'", dir).found) return HomeOutcome(name, "running session");
                    const session = company.sessions.get(SessionId(home["id"].get!long));
                    const staff = company.org.staff(session.staff_id);
                    Nullable!Position role;
                    if (!session.position_id.isNull) role = company.org.position(session.position_id.get);
                    else
                    {
                        auto seats = company.org.seatsOf(staff.id);
                        if (seats.length) role = seats[0];
                    }
                    return HomeOutcome(name, backfill(db.context.homesDir, dir, documents(session, staff, role).get.homeText, apply));
                });
            }
            catch (Exception e) results ~= HomeOutcome(name, e.msg);
        }
        return results;
    }
}

unittest
{
    import std.exception : collectExceptionMsg;

    import headcount.company : testCompany, testPosition;
    import headcount.company.kb : KbWrite;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;

    // Every template compiles in and fills.
    assert(entry(Entry.assignment, ["task.ticket": "T-7", "task.additionalbrief": "\n\nMind the locks."]).startsWith("You have been assigned ticket T-7."));
    assert(entry(Entry.assignment, ["task.ticket": "T-7", "task.additionalbrief": ""]).canFind(fill("testing/ticket")));
    assert(entry(Entry.brief, ["task.brief": "Count the rows."]).canFind("Count the rows."));
    assert(collectExceptionMsg(entry(Entry.brief, null)).startsWith("Unbound startup directive in entry/brief: {{value "));
    static foreach (name; TEMPLATES) assert(templateText(name).length);

    // Included articles are written in, once each, outside code fences; a missing one or a cycle is left as a reference and noted.
    StartupArticle[string] articles = ["kb:a": StartupArticle("kb:a", 2, "A says.\n@include(kb:b)"), "kb:b": StartupArticle("kb:b", 1, "B says."),
        "kb:loop": StartupArticle("kb:loop", 1, "@include(kb:loop)")];
    auto x = Expansion(slug => slug in articles ? Nullable!StartupArticle(articles[slug]) : Nullable!StartupArticle.init);
    assert(x.expand("Top.\n@include(kb:a)\n```\n@include(kb:b)\n```\n@include(kb:gone)\n@include(kb:loop)") == "Top.\nA says.\nB says.\n```\n@include(kb:b)\n```\n@kb:gone\n@kb:loop");
    assert(x.references.map!(a => a.slug).array == ["kb:a", "kb:b", "kb:loop"] && x.diagnostics == ["Unavailable startup guidance: kb:gone", "Include limit or cycle: kb:loop"]);

    // No guidance saved: no documents. With it: the home text carries the company, role and lifecycle parts, and the prompt the task and memories.
    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    company.db.run("UPDATE positions SET role_prompt='Write D.\n@include(kb:style)', description='Writes code' WHERE slug='coder'");
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu"));
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Write the store", assignee: "ada"));
    Session session;
    session.staff_id = ada.id;
    session.ticket_id = ticket;
    auto role = Nullable!Position(company.org.position("coder"));
    assert(company.startup.documents(session, ada, role).isNull);

    company.kb.save(KbWrite(by: manu, title: Nullable!string("Style"), body: Nullable!string("Tabs are four spaces.")));
    company.db.run("INSERT INTO startup_guidance (singleton, company_name, company_text) VALUES (1,'Acme','Be brief.')");
    company.memories.set(ada, "me", "build", "Use dub.");
    const d = company.startup.documents(session, ada, role, Nullable!Task(Task("Start on T-1.", "Nothing yet."))).get;
    assert(d.homeText.canFind("Organization: Acme") && d.homeText.canFind("Be brief.") && d.homeText.canFind("Write D.\nTabs are four spaces.") && d.homeText.canFind("You report to @manu."));
    assert(d.homeText.canFind(fill("testing/ticket")) && d.homeText.canFind("<!-- Startup KB revisions: kb:style v1 -->") && !d.homeText.canFind("{{"));
    assert(d.taskPrompt.canFind("Start on T-1.") && d.taskPrompt.canFind("- build: Use dub.") && d.taskPrompt.canFind("Nothing yet.") && d.hasPersonalNotes && !d.diagnostics.length);
    assert(company.startup.documents(session, ada, role).get.taskPrompt.length == 0);

    // The whole of what a session is told: those documents, who it is, and what its backend lets its shell do.
    {
        import headcount.company.workdirs : Workspace;

        Workspace w = {roleWorkdirs: ["D:/shared"]};
        Session run = session;
        run.runtime = "codex";
        const told = company.startup.guidance(run, ada, w);
        assert(told.startsWith(d.homeText.strip) && told.canFind("## Shell access\nCodex sandbox: ") && told.canFind(`to your session's role: ["D:/shared"]`), told);
        run.runtime = "claude";
        assert(!company.startup.guidance(run, ada, w).canFind("## Shell access"));
        run.runtime = "gemini";
        assert(company.startup.guidance(run, ada, w).canFind("## Tools\nGemini (agy) Confined denies"));
    }

    // Guidance too large for anyone to read is refused.
    company.db.run("UPDATE positions SET role_prompt=? WHERE slug='coder'", "x".replicate(MAX_FRAGMENT + 1));
    role = Nullable!Position(company.org.position("coder"));
    assert(collectExceptionMsg(company.startup.documents(session, ada, role)) == "Startup guidance for role coder is over 16 KiB; shorten it before this worker can start");
}

private string replicate(string s, size_t n)
{
    import std.array : rep = replicate;

    return rep(s, n);
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, readText, rmdirRecurse, tempDir;
    import std.path : buildPath;

    import headcount.company : testCompany;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire;
    import headcount.db : now;

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, manager: "manu")).id;
    assert(collectExceptionMsg(company.startup.backfillHomes(false)) == "Configure company startup guidance before backfilling homes");
    company.db.run("INSERT INTO startup_guidance (singleton, company_name, company_text) VALUES (1,'Acme','Be brief.')");
    assert(collectExceptionMsg(company.startup.backfillHomes(false)) == "Backfill requires a file-backed company database");
    const root = buildPath(tempDir, "headcount-backfill-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    company.db.context = new CompanyContext(root, "main");

    // Each home is judged by its latest session: one in use or gone is passed over, a blank one is filled when told to.
    string home(string name, string status)
    {
        const dir = buildPath(company.db.context.homesDir, name);
        company.db.run("INSERT INTO sessions (staff_id,status,home_dir,created_at,updated_at) VALUES (?,?,?,?,?)", ada, status, dir, now(), now());
        return dir;
    }

    const blank = home("S-1-ada", "idle"), busy = home("S-2-ada", "running");
    home("S-3-ada", "done");
    mkdirRecurse(blank);
    mkdirRecurse(busy);
    auto preview = company.startup.backfillHomes(false);
    assert(preview == [Startup.HomeOutcome("S-1", "ready"), Startup.HomeOutcome("S-2", "running session"), Startup.HomeOutcome("S-3", "missing or unsafe home")]);
    assert(!exists(buildPath(blank, "AGENTS.md")));
    assert(company.startup.backfillHomes(true)[0] == Startup.HomeOutcome("S-1", "created") && readText(buildPath(blank, "AGENTS.md")).canFind("Be brief."));
    assert(company.startup.backfillHomes(true)[0].outcome == "instruction file already exists" && !exists(buildPath(busy, "AGENTS.md")));
}

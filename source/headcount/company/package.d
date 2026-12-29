/**
 * One company's domain: its people, work, conversations and knowledge, and every rule about them. `Company` holds
 * the store and one service per area; a service reaches the others through it.
 */
module headcount.company;

public import headcount.company.types;

import headcount.company.context : CompanyContext;
import headcount.forge : Forge;
import headcount.forge.github : GitHub;
import headcount.db : DB;
import headcount.company.accounts : Accounts;
import headcount.company.coderefs : CodeRefs;
import headcount.company.conversations : Conversations;
import headcount.company.events : Events;
import headcount.company.kb : Kb;
import headcount.company.startup : Startup;
import headcount.company.links : Links;
import headcount.company.memories : Memories;
import headcount.company.org : Org;
import headcount.company.peerchats : PeerChats;
import headcount.pairs : Pairs;
import headcount.company.presence : Presence;
import headcount.company.projects : Projects;
import headcount.company.requests : Requests;
import headcount.company.reviews : Reviews;
import headcount.company.roles : Roles;
import headcount.company.runtimes : Runtimes;
import headcount.company.sessions : Sessions;
import headcount.company.activity : Activity;
import headcount.company.burn : Burn;
import headcount.company.spend : Spend;
import headcount.company.tags : Tags;
import headcount.company.vault : Vault;
import headcount.company.tickets : Tickets;
import headcount.company.workers : Workers;
import headcount.company.control : Control;
import headcount.company.evidence : Evidence;
import headcount.company.finalisation : Finalisation;
import headcount.company.forgeaccounts : ForgeAccounts;
import headcount.company.forgefeed : ForgeFeed;
import headcount.company.forgeartifacts : ForgeArtifacts;
import headcount.company.forgewatch : ForgeWatch;
import headcount.company.issuewatch : IssueWatch;
import headcount.company.pullmerges : PullMerges;
import headcount.company.pullstates : PullStates;
import headcount.company.ticketissues : TicketIssues;
import headcount.company.pullactions : PullActions;
import headcount.company.forgewrites : ForgeWrites;
import headcount.company.deletion : Deletion;
import headcount.company.homecleanup : HomeCleanup;
import headcount.company.workdirs : Workdirs;
import headcount.company.host : HostControl;
import headcount.company.landings : Landings;
import headcount.company.worktrees : Worktrees;
import headcount.company.handover : Handovers;
import headcount.company.imports : Imports;
import headcount.company.knowledgequery : KnowledgeSearch;
import headcount.company.recordsearch : RecordSearch;
import headcount.records : Records;

final class Company
{
    DB db;
    Org org; /// roles, people and who sits where
    Links links; /// references between entities
    Tags tags;
    Vault vault; /// files kept past their session
    Events events; /// what happened, and who is told
    Memories memories; /// side-context kept for a person, a role or a project
    Conversations conversations;
    PeerChats peerChats; /// private chats with people in the companies this one is paired with
    Pairs pairs; /// the companies this one has agreed to take commands from, kept by the server; null where it keeps none
    Requests requests; /// decisions and assistance asked of someone
    Kb kb; /// the knowledge base, and search across everything
    Startup startup; /// what a session is told when it starts
    Projects projects;
    Tickets tickets;
    CodeRefs codeRefs; /// where a ticket's code is said to be
    Reviews reviews; /// review rounds and their verdicts
    Accounts accounts; /// the sign-ins sessions run on
    Presence presence; /// who is doing what right now
    Roles roles; /// defining roles and what their workers run on
    Runtimes runtimes; /// what a session would run on
    Sessions sessions;
    Forge[] forges; /// the services that host its repositories
    Workers workers; /// spawning temporary workers and bringing them back
    Control control; /// directing a live session from outside it
    Finalisation finalisation; /// records about finishing a ticket's work; records only
    ForgeAccounts forgeAccounts; /// its accounts on forges, and the repositories its projects are linked to
    ForgeFeed forgeFeed; /// what the host has read from them: pull request feedback and issues
    ForgeWrites forgeWrites; /// the writes workers queue for the host to make there
    ForgeWatch forgeWatch; /// what the host watches for there: merges that complete tickets, checks that sign-offs wait for
    ForgeArtifacts forgeArtifacts; /// what agents ask to read and fetch of a linked repository's builds, for the host to do
    PullMerges pullMerges; /// the pull requests seen merged, each told once
    PullStates pullStates; /// how those of live tickets stand, to show beside their people
    PullActions pullActions; /// what reviews ask of pull requests, for the host to do
    TicketIssues ticketIssues; /// the issue on a forge that each ticket answers
    IssueWatch issueWatch; /// the issues of its repositories, watched for what is new
    Landings landings; /// reviewed commits queued to be published to master
    HostControl host; /// the host running its sessions, when one is
    HomeCleanup homeCleanup; /// taking session homes off the disk
    Workdirs workdirs; /// where each session may work
    Deletion deletion; /// deleting a worker's records
    Worktrees worktrees; /// the checkouts the host makes for its workers
    Evidence evidence; /// commands put on record against tickets
    Handovers handovers; /// passing work to a fresh session or to another agent
    Imports imports; /// taking in sessions somebody ran by hand in a vendor's client
    KnowledgeSearch knowledgeSearch; /// searching articles, conversations and tickets together, step by step
    RecordSearch recordSearch; /// finding text in the session records a person may read
    Spend spend; /// what the work cost
    Activity activity; /// what each member has been doing
    Burn burn; /// cost and tokens over time

    /**
     * This company's place in the table of loaded companies. It is the company part of every `Ref`, means
     * nothing outside this process, and is never stored: each company has its own database.
     */
    immutable ushort slot;

    // The loaded companies by slot; slot 0 is never used, so a zero `Ref` names nothing.
    private static __gshared Company[] loaded = [null];

    this(DB db)
    {
        synchronized (Company.classinfo)
        {
            size_t free = 1;
            while (free < loaded.length && loaded[free] !is null) free++;
            if (free == loaded.length)
            {
                if (free > ushort.max) throw new HeadcountError("Too many companies are loaded.");
                loaded ~= this;
            }
            else loaded[free] = this;
            slot = cast(ushort) free;
        }
        this.db = db;
        org = new Org(this);
        links = new Links(this);
        tags = new Tags(this);
        events = new Events(this);
        memories = new Memories(this);
        vault = new Vault(this);
        conversations = new Conversations(this);
        peerChats = new PeerChats(this);
        requests = new Requests(this);
        kb = new Kb(this);
        startup = new Startup(this);
        projects = new Projects(this);
        tickets = new Tickets(this);
        codeRefs = new CodeRefs(this);
        reviews = new Reviews(this);
        accounts = new Accounts(this);
        presence = new Presence(this);
        roles = new Roles(this);
        runtimes = new Runtimes(this);
        sessions = new Sessions(this);
        forges = [new GitHub];
        workers = new Workers(this);
        control = new Control(this);
        evidence = new Evidence(this);
        finalisation = new Finalisation(this);
        forgeAccounts = new ForgeAccounts(this);
        forgeFeed = new ForgeFeed(this);
        forgeWrites = new ForgeWrites(this);
        forgeWatch = new ForgeWatch(this);
        pullMerges = new PullMerges(this);
        pullStates = new PullStates(this);
        ticketIssues = new TicketIssues(this);
        issueWatch = new IssueWatch(this);
        forgeArtifacts = new ForgeArtifacts(this);
        pullActions = new PullActions(this);
        landings = new Landings(this);
        host = new HostControl(this);
        homeCleanup = new HomeCleanup(this);
        workdirs = new Workdirs(this);
        deletion = new Deletion(this);
        worktrees = new Worktrees(this);
        handovers = new Handovers(this);
        imports = new Imports(this);
        knowledgeSearch = new KnowledgeSearch(this);
        recordSearch = new RecordSearch(this);
        spend = new Spend(this);
        activity = new Activity(this);
        burn = new Burn(this);
    }

    /// The forge a pull request link belongs to; null when none of the company's knows it.
    Forge forgeOf(string url)
    {
        foreach (forge; forges)
            if (forge.isPull(url)) return forge;
        return null;
    }

    /// Where this company keeps its files; null for a database opened without one.
    CompanyContext context()
    {
        // A company opened on a bare database, as tests do, has no folders: say so instead of crashing on the first path.
        if (db.context is null) fail("This company has no home on disk.");
        return db.context;
    }

    private Records kept;

    /// The records of this company's agent sessions.
    Records records()
    {
        if (kept is null) kept = new Records(context.recordsDir);
        return kept;
    }

    /**
     * What this company is known by for good, here and to other servers. Its ID is a name: it can be changed, and
     * taken by another company afterwards. This is made once and never changes. Null before the company is founded.
     */
    string uid()
    {
        import std.uuid : randomUUID;

        import vibe.data.json : Json;

        import headcount.db : found;

        string read()
        {
            auto row = db.get("SELECT uid FROM company WHERE singleton=1");
            return row.found && row["uid"].type == Json.Type.string ? row["uid"].get!string : null;
        }

        if (auto known = read()) return known;
        db.run("UPDATE company SET uid=? WHERE singleton=1 AND uid IS NULL", randomUUID().toString);
        return read();
    }

    /// Close the company's database and give its slot back.
    void close()
    {
        synchronized (Company.classinfo)
            if (loaded[slot] is this) loaded[slot] = null;
        db.close();
    }

    /// The loaded company a reference belongs to; null when that slot is empty.
    static Company of(Ref reference)
    {
        synchronized (Company.classinfo)
            return reference.company < loaded.length ? loaded[reference.company] : null;
    }

    /// A reference to one of this company's entities.
    Ref refer(alias kind)(Id!kind id) => Ref(slot, id);

    /// ditto
    Ref refer(Entity kind, long row) => Ref(slot, kind, row);
}

/// Marks behaviour the D backend does not have yet, so a caller fails loudly instead of doing half the job.
noreturn notPorted(string what, string file = __FILE__, size_t line = __LINE__)
{
    throw new HeadcountError("Not available in the D backend yet: " ~ what, file, line);
}

version (unittest)
{
    /// A company over a fresh in-memory database.
    Company testCompany()
    {
        import headcount.db : testDb;

        return new Company(testDb());
    }

    /// Insert a role directly; returns its ID.
    PositionId testPosition(Company company, string slug, string title, PositionId reportsTo = PositionId.init, string kind = "standing", bool canManage = false)
    {
        import headcount.db : now, P;

        return PositionId(company.db.insert("INSERT INTO positions (slug,title,reports_to,kind,can_manage,created_at) VALUES (?,?,?,?,?,?)",
            slug, title, reportsTo ? P(reportsTo) : P(null), kind, canManage, now()));
    }
}

unittest
{
    auto first = testCompany(), second = testCompany();
    assert(first.slot != 0 && first.slot != second.slot);
    const ticket = first.refer(TicketId(12));
    assert(ticket.company == first.slot && Company.of(ticket) is first && Company.of(second.refer(Entity.staff, 1)) is second && ticket != second.refer(TicketId(12)));
    const freed = first.slot;
    first.close();
    assert(Company.of(ticket) is null);
    auto third = testCompany(); // a freed slot is used again
    assert(third.slot == freed);
    third.close();
    second.close();
}

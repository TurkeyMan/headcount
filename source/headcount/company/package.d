/**
 * One company's domain: its people, work, conversations and knowledge, and every rule about them. `Company` holds
 * the store and one service per area; a service reaches the others through it.
 */
module headcount.company;

public import headcount.company.types;

import headcount.company.context : CompanyContext;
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
import headcount.company.projects : Projects;
import headcount.company.requests : Requests;
import headcount.company.reviews : Reviews;
import headcount.company.roles : Roles;
import headcount.company.runtimes : Runtimes;
import headcount.company.sessions : Sessions;
import headcount.company.spend : Spend;
import headcount.company.tags : Tags;
import headcount.company.vault : Vault;
import headcount.company.tickets : Tickets;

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
    Requests requests; /// decisions and assistance asked of someone
    Kb kb; /// the knowledge base, and search across everything
    Startup startup; /// what a session is told when it starts
    Projects projects;
    Tickets tickets;
    CodeRefs codeRefs; /// where a ticket's code is said to be
    Reviews reviews; /// review rounds and their verdicts
    Accounts accounts; /// the sign-ins sessions run on
    Roles roles; /// defining roles and what their workers run on
    Runtimes runtimes; /// what a session would run on
    Sessions sessions;
    Spend spend; /// what the work cost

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
        requests = new Requests(this);
        kb = new Kb(this);
        startup = new Startup(this);
        projects = new Projects(this);
        tickets = new Tickets(this);
        codeRefs = new CodeRefs(this);
        reviews = new Reviews(this);
        accounts = new Accounts(this);
        roles = new Roles(this);
        runtimes = new Runtimes(this);
        sessions = new Sessions(this);
        spend = new Spend(this);
    }

    /// Where this company keeps its files; null for a database opened without one.
    CompanyContext context()
    {
        // A company opened on a bare database, as tests do, has no folders: say so instead of crashing on the first path.
        if (db.context is null) fail("This company has no home on disk.");
        return db.context;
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

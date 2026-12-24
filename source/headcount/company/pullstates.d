/**
 * How the pull requests of live tickets stand, for showing beside the people who work on them.
 *
 * The host reads each linked pull request again and again for what is said on it. What those readings say of
 * the pull request itself is kept here, in memory: nothing here decides a merge or a ticket's state.
 */
module headcount.company.pullstates;

import std.algorithm : any, canFind, count, filter, map;
import std.array : array, split;
import std.conv : to;
import std.string : toLower;
import std.typecons : Nullable;

import headcount.company : Company;
import headcount.company.forgewatch : FEEDBACK_EVERY_MS, CLOSED_EVERY_MS, Target;
import headcount.company.types;
import headcount.db : DB;
import headcount.forge : Numbered;
import headcount.forge.checks : Check, CheckState;
import headcount.forge.repository : Feedback;

enum PullState : string
{
    unknown = "unknown", /// not read, or not lately
    draft = "draft",
    open = "open",
    failed = "failed", /// open, with a failed check on its head
    merged = "merged",
    closed = "closed", /// without a merge
}

/// A pull request as it is shown beside a person.
struct PullView
{
    string url;
    long number;
    PullState state;
    Nullable!long age_seconds; /// since it was read
    bool stale = true;
    string label; /// what names it where the ticket's project is known: #12, app#12 or acme/app#12
}

/// How long checks on a head are left between readings: while some may still end, and once all have.
enum CHECKS_EVERY_MS = 60_000, CHECKS_SETTLED_MS = 5 * 60_000;

// After this many missed readings in a row a state is no longer shown.
private enum MISSED = 9;

final class PullStates
{
    private Company company;
    private DB db;

    private static struct Reading
    {
        bool open, draft, merged;
        string head;
        long at;
        // Of the checks on `checkedHead`, which is not the head after a push.
        string checkedHead;
        bool failed;
        long checksDue;
    }

    private Reading[string] readings; // by the pull request's address, in small letters

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// A linked pull request was read.
    void read(const Target t, const Feedback found, long at)
    {
        auto r = &readings.require(t.pr.toLower, Reading());
        r.open = found.open;
        r.draft = found.draft;
        r.merged = found.merged;
        r.head = found.head;
        r.at = at;
    }

    /// The commit whose checks are to be read now; empty when none are.
    string checksDue(const Target t, long at)
    {
        auto r = t.pr.toLower in readings;
        if (r is null || !r.open || r.draft || !r.head.length) return null;
        return r.checkedHead != r.head || at >= r.checksDue ? r.head : null;
    }

    /**
     * The checks on a commit were read; none when they could not be, which an account may lack the permission
     * for and which says nothing of the pull request. Where the repository names the checks it requires, only those count.
     */
    void checked(const Target t, string head, const Check[] checks, long at)
    {
        auto r = t.pr.toLower in readings;
        if (r is null) return;
        const required = company.forgeAccounts.requiredChecks(t.account, t.repository);
        const counted = checks.filter!(c => !required.length || required.any!(q => q.name == c.name && q.publisher == c.publisher)).array;
        r.checkedHead = head;
        r.failed = counted.any!(c => c.state == CheckState.failure);
        r.checksDue = at + (checks.any!(c => c.state == CheckState.queued || c.state == CheckState.running) || !checks.length ? CHECKS_EVERY_MS : CHECKS_SETTLED_MS);
    }

    /// The name of the one repository a project links; null when it links none or several.
    Nullable!string soleRepository(ProjectId project)
    {
        const names = linked(project);
        return names.length == 1 ? Nullable!string(names[0]) : Nullable!string.init;
    }

    /// The pull requests a ticket's code references name, as they stand at a moment.
    PullView[] of(TicketId ticket, long at)
    {
        PullView[] views;
        string[] repositories;
        foreach (r; company.codeRefs.of(ticket))
        {
            const url = r.pr_url.get("");
            if (!url.length || views.any!(v => v.url.toLower == url.toLower)) continue;
            const named = numbered(url);
            if (named.isNull) continue;
            PullView v = {url: url, number: named.get.number};
            if (auto known = url.toLower in readings)
            {
                const age = at > known.at ? at - known.at : 0;
                v.age_seconds = age / 1000;
                v.stale = age >= MISSED * (known.open ? FEEDBACK_EVERY_MS : CLOSED_EVERY_MS);
                if (!v.stale)
                    v.state = known.merged ? PullState.merged : !known.open ? PullState.closed : known.draft ? PullState.draft
                        : known.failed && known.checkedHead == known.head ? PullState.failed : PullState.open;
            }
            views ~= v;
            repositories ~= named.get.repository.toLower;
        }
        if (!views.length) return views;
        const project = company.tickets.get(ticket).project_id;
        const own = project.isNull ? null : linked(project.get);
        const known = all() ~ repositories;
        foreach (i, ref v; views) v.label = labelOf(repositories[i], v.number, own, known);
        return views;
    }

    private Nullable!Numbered numbered(string url)
    {
        foreach (forge; company.forges)
        {
            auto named = forge.pull(url);
            if (!named.isNull) return named;
        }
        return Nullable!Numbered.init;
    }

    private string[] linked(ProjectId project)
    {
        return db.all("SELECT r.name FROM forge_project_repositories p JOIN forge_account_repositories r USING (account_id,repo_id) WHERE p.project_id=? ORDER BY r.name", project)
            .map!(r => r["name"].get!string.toLower).array;
    }

    private string[] all()
    {
        return db.all("SELECT DISTINCT r.name FROM forge_project_repositories p JOIN forge_account_repositories r USING (account_id,repo_id) ORDER BY r.name")
            .map!(r => r["name"].get!string.toLower).array;
    }
}

/**
 * What names a pull request in few words. Its number is enough in the one repository its project links. Any other
 * is given with the repository's name, and with its owner too where another known repository has that name.
 */
string labelOf(string repository, long number, const string[] own, const string[] known)
{
    static string shortOf(string name) => name.split("/")[$ - 1];
    const ref_ = "#" ~ number.to!string;
    if (own.length == 1 && own[0] == repository) return ref_;
    const clash = known.any!(k => k != repository && shortOf(k) == shortOf(repository));
    return (clash ? repository : shortOf(repository)) ~ ref_;
}

unittest
{
    assert(labelOf("acme/app", 4, ["acme/app"], ["acme/app"]) == "#4");
    assert(labelOf("acme/app", 4, ["acme/app", "acme/site"], ["acme/app", "acme/site"]) == "app#4");
    assert(labelOf("acme/app", 4, null, ["acme/app", "other/app"]) == "acme/app#4");
}

unittest
{
    import headcount.company : testCompany;
    import headcount.company.coderefs : CodeTarget;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;
    import headcount.forge.github : GitHub;

    auto company = testCompany();
    scope (exit) company.close();
    company.forges = [new GitHub];
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Vacuum the store"));
    enum PR = "https://github.com/Acme/app/pull/4";
    alias S = Nullable!string;
    company.codeRefs.add(ticket, manu, CodeTarget(repo_url: S("https://github.com/Acme/app"), pr_url: S(PR)));
    auto states = company.pullStates;

    // Unread, it is known by name alone.
    assert(states.of(ticket, 0) == [PullView(PR, 4, PullState.unknown, Nullable!long.init, true, "app#4")]);

    Target t = {account: 1, repository: "501", name: "acme/app", number: 4, pr: PR};
    PullState at(long ms) => states.of(ticket, ms)[0].state;
    Feedback f = {open: true, draft: true, head: "aaa"};
    states.read(t, f, 1000);
    assert(at(6000) == PullState.draft && states.of(ticket, 6000)[0].age_seconds.get == 5 && !states.checksDue(t, 6000).length);

    // Marked ready, its checks are read: a failure shows until something new is pushed.
    f.draft = false;
    states.read(t, f, 2000);
    assert(at(2000) == PullState.open && states.checksDue(t, 2000) == "aaa");
    states.checked(t, "aaa", [Check("build", "github-actions", 1, "", CheckState.failure), Check("lint", "github-actions", 2, "", CheckState.running)], 2000);
    assert(at(2000) == PullState.failed && !states.checksDue(t, 2000).length && states.checksDue(t, 2000 + CHECKS_EVERY_MS) == "aaa");
    f.head = "bbb";
    states.read(t, f, 3000);
    assert(at(3000) == PullState.open && states.checksDue(t, 3000) == "bbb");
    states.checked(t, "bbb", [Check("build", "github-actions", 3, "", CheckState.success)], 3000);
    assert(at(3000) == PullState.open && !states.checksDue(t, 3000 + CHECKS_EVERY_MS).length && states.checksDue(t, 3000 + CHECKS_SETTLED_MS) == "bbb");

    // One no longer being read is not shown as it once was. One that ended stays longer.
    assert(at(3000 + MISSED * FEEDBACK_EVERY_MS) == PullState.unknown);
    f.open = false;
    states.read(t, f, 4000);
    assert(at(4000 + MISSED * FEEDBACK_EVERY_MS) == PullState.closed);
    f.merged = true;
    states.read(t, f, 4000);
    assert(at(4000) == PullState.merged && !states.checksDue(t, 9_000_000).length);
}

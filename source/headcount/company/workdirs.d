/**
 * Where a session may work.
 *
 * A session writes in its home. Beyond that it is granted folders from several places: the open tickets
 * assigned to its agent, its role, the host's operator, and lists people keep for a project, a worker or the
 * session itself. This module answers what those come to for one session: the folders its backend is told of,
 * and whether one path lies in them.
 *
 * A grant is a name on the disk, and names can be redirected. So a folder granted by a list counts only while
 * it is still the directory it names, and never when it reaches a company's own data: no agent is to be handed
 * the database it is recorded in.
 */
module headcount.company.workdirs;

import std.algorithm : any, canFind, filter, map;
import std.array : array;
import std.conv : to;
import std.path : absolutePath, buildNormalizedPath, buildPath, dirName;
import std.typecons : Nullable;

import vibe.data.json : deserializeJson, Json, serializeToJsonString;

import headcount.agent.profile : canonical;
import headcount.company : Company;
import headcount.company.context : realPath;
import headcount.company.roles : grantedFolders;
import headcount.company.types;
import headcount.company.vault : within;
import headcount.db : DB;

/// Whose list of folders.
enum WorkdirScope
{
    project,
    worker,
    session,
}

/// A list of folders as its editor sees it.
struct WorkdirList
{
    string[] configured; /// as saved
    string[] available; /// those that count now
    long version_; /// what a caller sends back when saving, to show which list it edited
}

/// Where one session works.
struct Workspace
{
    string cwd; /// its home, by its real name where it has one
    string[] additionalDirectories; /// every other folder it is granted, for its backend
    string[] roleWorkdirs; /// those its role grants
    string[] additionalWorkdirs; /// those the project, worker and session lists grant

    /// Every folder it may write in, its home first.
    string[] writable() const => cwd ~ additionalDirectories.dup;
}

/// Folders that are still the directories they name: none that has gone, or that a link now takes elsewhere.
string[] stillThere(const string[] folders)
{
    import std.file : isDir;

    string[] kept;
    foreach (folder; folders)
    {
        try
        {
            if (realPath(folder) == folder && folder.isDir) kept ~= folder;
        }
        catch (Exception) {}
    }
    return kept;
}

/// Whether a folder is a filesystem root, overlaps one of the company homes given, or lies in or under a company's data.
bool isProtected(string path, const string[] companyHomes)
{
    import std.file : exists;

    if (dirName(path) == path || companyHomes.any!(home => within(home, path) || within(path, home))) return true;
    for (auto current = path; dirName(current) != current; current = dirName(current))
        if (buildPath(current, "harness.db").exists) return true;
    return false;
}

final class Workdirs
{
    private Company company;

    /// The folders the host's operator grants every role.
    string[] shared_;
    /// The homes of the other companies this server runs. Given by the server at startup, never by a request.
    string[] peerHomes;
    /// Whether agents' processes are confined to their folders, so that a grant is what an agent can reach and not only what it is told.
    bool confined;
    /// Files and folders outside every company that confined agents may read. Given by the server's operator.
    string[] readable;

    /// The server's own files outside the folders above, which confined agents do not see.
    string[] serverFiles;

    this(Company company)
    {
        this.company = company;
    }

    private DB db() => company.db;

    /// Whether a folder may not be granted: it reaches a company's own data, or is a filesystem root.
    bool refused(string path)
    {
        return isProtected(path, protected_());
    }

    /// Keep a file of the server's own from confined agents, wherever it is. In a folder of the server's they see nothing as it is.
    void hide(string file)
    {
        const real_ = canonical(file), path = real_.length ? real_ : buildNormalizedPath(absolutePath(file));
        if (!protected_().any!(home => within(home, path))) serverFiles ~= path;
    }

    /// The folders of this company, the others and the server, by their real names.
    string[] protected_()
    {
        string[] homes;
        if (db.context !is null) homes ~= db.context.home;
        homes ~= peerHomes;
        return homes.map!((home) { const real_ = canonical(home); return real_.length ? real_ : home; }).array;
    }

    /// Of the folders a list holds, those that count now.
    string[] available(const string[] folders) => stillThere(folders).filter!(folder => !refused(folder)).array;

    private struct Record
    {
        long id;
        string table;
        string[] configured;
        long version_;
    }

    private Record record(WorkdirScope scope_, string reference)
    {
        Record r;
        final switch (scope_)
        {
        case WorkdirScope.project:
            r.id = company.projects.get(reference).id.value;
            r.table = "projects";
            break;
        case WorkdirScope.worker:
            r.id = company.org.staff(reference).id.value;
            r.table = "staff";
            break;
        case WorkdirScope.session:
            r.id = company.sessions.get(SessionId(reference.to!long)).id.value;
            r.table = "sessions";
            break;
        }
        const row = db.get("SELECT additional_workdirs,workdirs_version FROM " ~ r.table ~ " WHERE id=?", r.id);
        r.configured = deserializeJson!(string[])(row["additional_workdirs"].get!string);
        r.version_ = row["workdirs_version"].get!long;
        return r;
    }

    package string[] configured(string table, long id)
    {
        return deserializeJson!(string[])(db.get("SELECT additional_workdirs FROM " ~ table ~ " WHERE id=?", id)["additional_workdirs"].get!string);
    }

    /// Whether someone may keep these lists: an active human with management rights.
    bool mayManage(StaffId by)
    {
        const actor = company.org.staff(by);
        return actor.kind == StaffKind.human && actor.status == StaffStatus.active && company.org.canManage(actor);
    }

    /// A list, for its editor.
    WorkdirList list(StaffId by, WorkdirScope scope_, string reference)
    {
        if (!mayManage(by)) fail("Only a human manager can manage additional working folders.");
        const r = record(scope_, reference);
        return WorkdirList(r.configured.dup, available(r.configured), r.version_);
    }

    /**
     * Save a list. `version_` is the one the caller read, so that two editors cannot overwrite each other. A folder
     * already on the list may stay while it is unavailable; a new one must be there and may not be protected.
     */
    WorkdirList save(StaffId by, WorkdirScope scope_, string reference, Json folders, Json version_)
    {
        if (!mayManage(by)) fail("Only a human manager can manage additional working folders.");
        if (folders.type != Json.Type.array || folders.length > 64) fail("Additional folders must be a list of up to 64 absolute directory paths.");
        return db.tx({
            const r = record(scope_, reference);
            if (version_.type != Json.Type.int_ || version_.get!long != r.version_) fail("The folder list changed. Reload before saving.");
            if (scope_ == WorkdirScope.worker && company.org.staff(StaffId(r.id)).kind != StaffKind.agent) fail("Only workers have additional working folders.");
            if (scope_ == WorkdirScope.session && company.sessions.get(SessionId(r.id)).status == SessionStatus.done) fail("This session has ended.");
            string[] paths;
            foreach (candidate; folders)
            {
                if (candidate.type != Json.Type.string) fail("Worker workdirs must contain absolute directory paths.");
                const given = candidate.get!string;
                const path = r.configured.canFind(given) ? given : grantedFolders([given])[0];
                const real_ = canonical(path);
                if (refused(path) || refused(real_.length ? real_ : path))
                    fail("Additional folders cannot include a filesystem root, a company database folder, or an ancestor of one.");
                if (!paths.canFind(path)) paths ~= path;
            }
            if (paths == r.configured) return WorkdirList(paths, available(paths), r.version_);
            db.run("UPDATE " ~ r.table ~ " SET additional_workdirs=?,workdirs_version=workdirs_version+1 WHERE id=?", serializeToJsonString(paths), r.id);
            return WorkdirList(paths, available(paths), r.version_ + 1);
        });
    }

    /**
     * Where a session's backend is run: its home, or for a session taken in from outside the folder it was
     * run in. That folder is its worker's by their own list; taken off it, the session cannot carry on there.
     */
    string launchDir(const Session s, string home)
    {
        if (s.launch_cwd.get("").length == 0) return home;
        if (!available(record(WorkdirScope.worker, company.org.staff(s.staff_id).handle).configured).canFind(s.launch_cwd.get))
            fail("The imported working folder is unavailable or its personal grant was removed. Restore that folder in Worker Settings before resuming.");
        return s.launch_cwd.get;
    }

    /// The folders the lists grant a session: its worker's, its own, and those of the projects of its role and of the open ticket it is assigned.
    string[] additional(const Session s)
    {
        Nullable!ProjectId[] projects;
        if (!s.position_id.isNull) projects ~= company.org.position(s.position_id.get).project_id;
        else
        {
            auto seats = company.org.seatsOf(s.staff_id);
            if (seats.length) projects ~= seats[0].project_id;
        }
        if (!s.ticket_id.isNull)
        {
            const t = company.tickets.get(s.ticket_id.get);
            if (t.assignee_id.get(StaffId.init) == s.staff_id && t.status != TicketStatus.done && t.status != TicketStatus.cancelled) projects ~= t.project_id;
        }
        string[] paths = configured("staff", s.staff_id.value);
        if (s.id) paths ~= configured("sessions", s.id.value);
        foreach (project; projects)
            if (!project.isNull) paths ~= configured("projects", project.get.value);
        string[] once;
        foreach (path; paths)
            if (!once.canFind(path)) once ~= path;
        return available(once);
    }

    /// The folders a session's role granted when it began and still grants. One removed and added again is a new grant, for later sessions.
    string[] ofRole(const Session s)
    {
        if (s.position_id.isNull || !s.role_workdir_ids.length || s.role_workdir_ids == "[]") return null;
        const original = deserializeJson!(long[])(s.role_workdir_ids);
        return stillThere(company.roles.folders(s.position_id.get).filter!(grant => original.canFind(grant.id)).map!(grant => grant.path).array);
    }

    /// The folders the open tickets assigned to someone grant.
    string[] ofTickets(StaffId staff)
    {
        string[] dirs;
        foreach (row; db.all("SELECT workdirs FROM tickets WHERE assignee_id=? AND status NOT IN ('done','cancelled')", staff))
            dirs ~= deserializeJson!(string[])(row["workdirs"].get!string);
        // A ticket's list is not checked when it is saved, as the others are.
        return confined ? dirs.filter!((dir) { const real_ = canonical(dir); return real_.length && !refused(real_); }).array : dirs;
    }

    /**
     * Refuse folders on a ticket that whoever puts them there may not hand on: any agent can file a ticket and
     * take it, so a confined one may name only folders it works in itself. `already` are those the ticket has.
     */
    void checkGrant(StaffId by, SessionId session, const string[] folders, const string[] already = null)
    {
        if (!confined || company.org.staff(by).kind == StaffKind.human) return;
        foreach (folder; folders)
        {
            if (already.canFind(folder)) continue;
            const real_ = canonical(folder);
            if (!session || !real_.length || !mayWrite(company.sessions.get(session), real_))
                fail("You can put only folders you work in yourself on a ticket, and " ~ folder ~ " is not one. Ask a human manager to add it.");
        }
    }

    /**
     * Where a session works. Its home is where its backend runs, so a granted folder inside the home is not named
     * again. A ticket's folder is kept even when it is not there now.
     */
    Workspace workspace(const Session s)
    {
        Workspace w;
        const home = s.home_dir.get("");
        const realHome = canonical(home);
        w.cwd = realHome.length ? realHome : buildNormalizedPath(absolutePath(home));
        w.roleWorkdirs = ofRole(s);
        w.additionalWorkdirs = additional(s);
        void add(string path)
        {
            if (!w.additionalDirectories.canFind(path)) w.additionalDirectories ~= path;
        }

        foreach (path; shared_ ~ ofTickets(s.staff_id))
        {
            const actual = canonical(path);
            if (realHome.length && actual.length && within(realHome, actual)) continue;
            add(actual.length ? actual : buildNormalizedPath(absolutePath(path)));
        }
        foreach (root; w.roleWorkdirs ~ w.additionalWorkdirs)
            if (!within(w.cwd, root)) add(root);
        return w;
    }

    /**
     * Whether a session may write to a path. In its home and its tickets' folders the path is taken as written,
     * or by its real name. In a folder granted by a list or a role it must also lie there once every link in it is followed, so that
     * a link inside a granted folder cannot lead out of it.
     */
    bool mayWrite(const Session s, string path)
    {
        const home = s.home_dir.get("");
        const realHome = canonical(home);
        string[] plain = [realHome.length ? realHome : buildNormalizedPath(absolutePath(home))];
        foreach (granted; shared_ ~ ofTickets(s.staff_id))
        {
            const actual = canonical(granted);
            plain ~= actual.length ? actual : buildNormalizedPath(absolutePath(granted));
        }
        if (plain.any!(d => within(d, path))) return true;
        const actual = canonical(path);
        if (!actual.length) return false;
        // A path written under another name of the home, a short one say, is in the home all the same.
        if (plain.any!(d => within(d, actual))) return true;
        if (!refused(actual) && additional(s).any!(root => within(root, path) && within(root, actual))) return true;
        return ofRole(s).any!(root => within(root, path) && within(root, actual));
    }
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir;
    import std.path : rootName;

    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;
    import headcount.db : now;

    const root = realPath(tempDir).buildPath("headcount-workdirs-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    const home = buildPath(root, "company"), shared_ = buildPath(root, "shared"), own = buildPath(root, "own"), granted = buildPath(root, "ticket"),
        sessionHome = buildPath(home, "homes", "S-1-ada");
    foreach (dir; [home, shared_, own, sessionHome]) mkdirRecurse(dir);

    auto company = testCompany();
    scope (exit) company.close();
    company.db.context = new CompanyContext(home, "main");
    company.accounts.hostAccount = "";
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    auto dirs = company.workdirs;

    // A company's own data is never granted, nor what holds it; a root neither.
    assert(dirs.refused(home) && dirs.refused(buildPath(home, "homes")) && dirs.refused(root) && !dirs.refused(own) && isProtected(rootName(root), null));

    // A list is kept by a human manager, against the version they read.
    assert(collectExceptionMsg(dirs.list(ada, WorkdirScope.worker, "ada")) == "Only a human manager can manage additional working folders.");
    auto list = dirs.list(manu, WorkdirScope.worker, "ada");
    assert(!list.configured.length && list.version_ == 0);
    assert(collectExceptionMsg(dirs.save(manu, WorkdirScope.worker, "ada", Json([Json(home)]), Json(0)))
        == "Additional folders cannot include a filesystem root, a company database folder, or an ancestor of one.");
    assert(collectExceptionMsg(dirs.save(manu, WorkdirScope.worker, "manu", Json([Json(own)]), Json(0))) == "Only workers have additional working folders.");
    list = dirs.save(manu, WorkdirScope.worker, "ada", Json([Json(own)]), Json(0));
    assert(list.configured == [own] && list.available == [own] && list.version_ == 1);
    assert(collectExceptionMsg(dirs.save(manu, WorkdirScope.worker, "ada", Json.emptyArray, Json(0))) == "The folder list changed. Reload before saving.");
    assert(dirs.save(manu, WorkdirScope.worker, "ada", Json([Json(own)]), Json(1)).version_ == 1);

    // A session works in its home, and in what the operator, its tickets and the lists grant.
    dirs.shared_ = [shared_];
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Count the rows", assignee: "ada"));
    company.db.run("UPDATE tickets SET workdirs=? WHERE id=?", serializeToJsonString([granted]), ticket);
    const id = SessionId(company.db.insert("INSERT INTO sessions (staff_id,status,home_dir,created_at,updated_at) VALUES (?,'idle',?,?,?)", ada, sessionHome, now(), now()));
    auto s = company.sessions.get(id);
    auto w = dirs.workspace(s);
    assert(w.cwd == sessionHome && w.additionalDirectories == [shared_, granted, own] && w.additionalWorkdirs == [own] && !w.roleWorkdirs.length
        && w.writable == [sessionHome, shared_, granted, own]);
    assert(dirs.mayWrite(s, buildPath(sessionHome, "a.txt")) && dirs.mayWrite(s, buildPath(granted, "new", "b.txt")) && dirs.mayWrite(s, buildPath(own, "c.txt"))
        && dirs.mayWrite(s, buildPath(shared_, "d.txt")) && !dirs.mayWrite(s, buildPath(root, "elsewhere", "e.txt")) && !dirs.mayWrite(s, buildPath(home, "harness.db")));

    // A folder that has gone stops counting, and stays on its list for whoever edits it.
    rmdirRecurse(own);
    assert(!dirs.additional(s).length && !dirs.mayWrite(s, buildPath(own, "c.txt")) && dirs.list(manu, WorkdirScope.worker, "ada").configured == [own]
        && !dirs.list(manu, WorkdirScope.worker, "ada").available.length);
    // The session's own list counts for it alone.
    mkdirRecurse(own);
    assert(dirs.save(manu, WorkdirScope.worker, "ada", Json.emptyArray, Json(1)).version_ == 2 && !dirs.additional(s).length);
    assert(dirs.save(manu, WorkdirScope.session, id.to!string, Json([Json(own)]), Json(0)).available == [own] && dirs.additional(company.sessions.get(id)) == [own]);

    // An agent whose processes are confined cannot widen that by a ticket of its own: it puts on one only what it has. A person may put anything.
    auto take = (StaffId by, string folder) {
        import headcount.company.tickets : TicketPatch;

        TicketPatch p;
        p.workdirs = [granted, folder];
        return company.tickets.update(ticket, by, p, Nullable!(imported!"headcount.company.tickets".Signoff).init, by == ada ? id : SessionId.init);
    };
    const elsewhere = buildPath(root, "elsewhere");
    mkdirRecurse(elsewhere);
    take(ada, elsewhere);
    dirs.confined = true;
    assert(dirs.ofTickets(ada).canFind(elsewhere));
    take(manu, own);
    assert(collectExceptionMsg(take(ada, elsewhere)) == "You can put only folders you work in yourself on a ticket, and " ~ elsewhere ~ " is not one. Ask a human manager to add it.");
    take(ada, buildPath(sessionHome));
    // One that reaches a company's own data does not count, whoever put it there.
    take(manu, home);
    assert(!dirs.ofTickets(ada).canFind(home) && dirs.ofTickets(ada).canFind(granted) && !company.sessions.writablePath(id, buildPath(home, "harness.db")).length);

    // Of the server's own files only those outside its folders have to be hidden one by one. One that is not there yet may come.
    foreach (file; [buildPath(home, "auth.db"), buildPath(elsewhere, "auth.db"), buildPath(elsewhere, "auth.db-wal")]) dirs.hide(file);
    assert(dirs.serverFiles == [buildPath(canonical(elsewhere), "auth.db"), buildPath(canonical(elsewhere), "auth.db-wal")]);
}

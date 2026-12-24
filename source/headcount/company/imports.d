/**
 * Taking in a session somebody ran by hand in a vendor's client, to be carried on by a new worker.
 *
 * The session's backend lists what its client holds (`AgentBackend.externals`) and reads the transcript
 * (`AgentBackend.captured`), or asks the client for it where it keeps none (`AgentBackend.told`). What is read goes into the new session's record, and from there on the session
 * is like any other: its first turn is given its history from the record, as a session that moved to another
 * account is. The original is left as it was, in its client, for the person whose it is.
 */
module headcount.company.imports;

import core.sync.mutex : Mutex;
import core.thread : Thread;
import core.time : msecs, seconds;
import std.algorithm : all, any, canFind, filter, map;
import std.array : array;
import std.conv : to;
import std.path : baseName, isAbsolute;
import std.string : strip, toLower;
import std.typecons : Nullable;

import vibe.data.json : deserializeJson, Json;
import vibe.data.serialization : embedNullable;

import headcount.background : background;
import headcount.agent : Account, AccountKind, AgentBackend, agentBackend, backendOf, External, nativeProfile, noRuntimeReason;
import headcount.db : now;
import headcount.records : Segment;
import headcount.agent.externals : ListingStopped;
import headcount.agent.profile : canonical;
import headcount.agent.projectnotes : folderName, noteFolderFor, noteFolders, Notes, readNotes;
import headcount.company : Company;
import headcount.company.memories : Memory;
import headcount.company.org : Hire, StaffPatch;
import headcount.company.sessions : Queue;
import headcount.company.types;
import headcount.company.vault : within;
import headcount.company.workdirs : WorkdirScope;
import headcount.wire : toWire;

/// How many sessions a listing offers.
private enum OFFERED = 160;

/// What is said when an account's sign-in changed between a listing and what was done with it.
enum IMPORT_PROFILE_CHANGED = "The native account profile changed. Reload the external session list and reimport the session.";

private enum SOURCE_CHANGED = "The source session or working folder changed. Reload the list before importing.";

private enum NO_SCOPE = "Choose where to put the memories.";
private enum LIST_FAILED = "Could not list sessions from the selected account. Check the runtime installation and sign-in.";

/// Where a session taken in will be run.
enum Launch : string
{
    original = "original", /// in the folder it was run in, which the worker is granted
    home = "home", /// in the worker's home, because that folder cannot be granted
}

/// A session that may be taken in.
struct Offered
{
    string id, profile, title, cwd;
    Nullable!string model, effort;
    Nullable!long updated;
    Launch launch;
    bool liveCheckout; /// always false: this server is not run from a checkout a session could be working in
}

/// What a person asks for when taking a session in.
struct Taking
{
    string position, name, handle, account;
    string id, profile, cwd;
    Launch launch;
    Nullable!NotesWanted memories; /// the client's memories of the project, to be taken in with the session
}

/// Which of a client's memories to take in, and into what.
struct NotesWanted
{
    string scope_; /// a memory scope, or `worker` for the worker being made
    string[] keys;
}

/// What taking a memory in would do.
enum NoteStatus : string
{
    new_ = "new",
    update = "update",
    same = "same",
    skip = "skip",
}

/// One of a client's memories, compared with what a scope holds.
struct NoteRow
{
    string file;
    Nullable!string key;
    string summary;
    long chars;
    Nullable!string type;
    NoteStatus status;
    @embedNullable Nullable!string reason; /// why it is left out
}

/// Where memories can go, as a person chooses it.
struct NoteScope
{
    string scope_;
    string label;
}

/// What a session's folder holds, and where it can go.
struct SessionNotes
{
    Nullable!string folder; /// null when the client keeps none for it
    string scope_;
    NoteScope[] scopes;
    NoteRow[] rows;
}

struct NotesPreview
{
    string folder;
    string scope_;
    NoteRow[] rows;
}

/// What taking memories in did, by key.
struct NotesTaken
{
    string scope_;
    string[] added, updated, unchanged;
}

/// A folder of memories, and why it is likely to be a project's.
struct ProjectNotes
{
    string folder;
    long count;
    Nullable!string path, why;
}

/**
 * Runs a job on another thread while the one who asked for it waits without holding theirs. A client can take
 * seconds to answer, and a transcript can be long. Unset, a job runs where it was asked for.
 */
__gshared void function(void delegate() job) aside;

private T apart(T)(T delegate() work)
{
    if (aside is null) return work();
    T got;
    Throwable wrong;
    aside({
        try got = work();
        catch (Throwable t) wrong = t;
    });
    if (wrong !is null) throw wrong;
    return got;
}

/// What an account's client was last found to hold, for a listing that answers at once.
private final class Snapshot
{
    string profile;
    External[] rows;
    bool listed, refreshing;
    string error;
}

final class Imports
{
    private Company company;
    private Mutex guard;
    private Snapshot[AccountId] snapshots;
    private bool[string] taking;

    /// Lists what an account's client holds; `env` is what the client is run with. The account's backend does unless something else is put here. Called on whatever thread asks.
    External[] delegate(const Account a, string[string] env, string only) lister;

    /// Asks an account's client for a session's history. The account's backend does unless something else is put here. Called on whatever thread asks.
    AgentBackend.Told delegate(const Account a, string[string] env, string id) teller;

    /// Told of each listing that failed and of one that then came good. Called on the thread that listed.
    void delegate(string line) log;

    /// How many times a refresh lists before it reports a failure.
    enum REFRESH_ATTEMPTS = 2;

    this(Company company)
    {
        this.company = company;
        guard = new Mutex;
        lister = (const Account a, string[string] env, string only) {
            import std.file : tempDir;

            return backendOf(a).externals(a, env, tempDir, only);
        };
        teller = (const Account a, string[string] env, string id) => backendOf(a).told(a, env, id);
    }

    private void humansOnly(StaffId by)
    {
        if (!company.workdirs.mayManage(by)) fail("Only a human manager can import external sessions.");
    }

    private static bool usable(const Account a)
    {
        return a.disabled_at.isNull && a.kind != AccountKind.apiKey && noRuntimeReason(a) is null && backendOf(a).listsExternals;
    }

    /// The accounts whose sessions can be listed.
    Json accounts(StaffId by)
    {
        humansOnly(by);
        auto found = Json.emptyArray;
        foreach (a; company.accounts.all)
            if (usable(a)) found ~= Json(["name": Json(a.name), "provider": Json(a.provider), "runtime": Json(backendOf(a).label)]);
        return found;
    }

    private Account chosen(StaffId by, string name)
    {
        humansOnly(by);
        foreach (a; company.accounts.all)
            if (a.name == name && usable(a)) return a;
        fail("Choose a runnable account with a session profile.");
        assert(0);
    }

    /**
     * Of the sessions a client holds, those this company may take in now: not already a session of its own, and
     * run somewhere other than a worker's home.
     */
    Offered[] eligible(const Account account, const External[] rows, string only = null)
    {
        import std.file : exists, isDir;

        bool[string] owned;
        foreach (row; company.db.all("SELECT sdk_session_id AS id FROM sessions WHERE (runtime=? OR runtime IS NULL) AND sdk_session_id IS NOT NULL
            UNION SELECT import_source FROM sessions WHERE import_provider=? AND import_source IS NOT NULL AND (import_pending=0 OR status<>'done')
            UNION SELECT import_fork FROM sessions WHERE import_provider=? AND import_fork IS NOT NULL", account.provider, account.provider, account.provider))
            owned[row["id"].get!string] = true;
        const profile = nativeProfile(account);
        const homes = company.context.homesDir;
        const realHomes = canonical(homes);

        // Many sessions share a folder: each is looked at once.
        static struct Place
        {
            bool allowed;
            string cwd;
            Launch launch;
        }

        Place[string] places;
        Place place(string raw)
        {
            if (auto known = raw in places) return *known;
            Place p;
            const actual = canonical(raw);
            const inHomes = within(homes, raw) || (actual.length && (within(homes, actual) || (realHomes.length && within(realHomes, actual))));
            if (!inHomes)
            {
                p.allowed = true;
                p.cwd = raw;
                p.launch = Launch.home;
                if (actual.length && actual.exists && actual.isDir && !company.workdirs.refused(actual))
                {
                    p.cwd = actual;
                    p.launch = Launch.original;
                }
            }
            places[raw] = p;
            return p;
        }

        Offered[] offered;
        foreach (row; rows)
        {
            if (!row.id.length || (only.length && row.id != only) || row.id in owned || !row.cwd.length || row.cwd.length > 1024 || !isAbsolute(row.cwd)) continue;
            const p = place(row.cwd);
            if (!p.allowed) continue;
            Offered o = {id: row.id, profile: profile, title: row.title.length ? row.title : baseName(p.cwd), cwd: p.cwd, launch: p.launch};
            if (row.model.length) o.model = row.model;
            if (row.effort.length) o.effort = row.effort;
            if (row.updated > 0) o.updated = row.updated;
            offered ~= o;
        }
        return offered;
    }

    /// Those of a listing that a search finds; without one, optionally a single session for each title.
    static Offered[] pick(Offered[] rows, string query, bool groupTitles)
    {
        import std.string : strip, toLower;
        import std.array : split, join;

        const needle = query.strip.toLower;
        Offered[] picked;
        if (groupTitles && !needle.length)
        {
            bool[string] titles;
            foreach (row; rows)
            {
                const key = row.title.split.join(" ").toLower;
                if (key in titles) continue;
                titles[key] = true;
                picked ~= row;
            }
        }
        else picked = rows.filter!(row => [row.title, row.cwd, row.id].any!(value => value.toLower.canFind(needle))).array;
        return picked.length > OFFERED ? picked[0 .. OFFERED] : picked;
    }

    // ── the memories a client keeps ──

    private Account notesAccount(StaffId by, string name)
    {
        humansOnly(by);
        foreach (a; company.accounts.all)
            if (a.name == name && usable(a) && backendOf(a).keepsProjectNotes) return a;
        fail("Choose a runnable Claude account.");
        assert(0);
    }

    private static string profileOf(const Account a)
    {
        import headcount.agent : profileDir;

        return a.kind == AccountKind.profile ? profileDir(a) : backendOf(a).defaultProfileDir();
    }

    /// Where the memories of a session can go: the role's project first, else the role, then the new worker. A company-wide role offers every project too.
    private NoteScope[] noteScopes(string position)
    {
        const role = company.org.position(position);
        NoteScope[] projects;
        foreach (row; company.db.all("SELECT slug,name FROM projects WHERE CASE WHEN ? IS NULL THEN status<>'complete' ELSE id=? END ORDER BY slug", role.project_id, role.project_id))
            projects ~= NoteScope("P:" ~ row["slug"].get!string, "Project: " ~ row["name"].get!string);
        auto own = [NoteScope(role.slug, "Role: " ~ role.title)];
        return (role.project_id.isNull ? own ~ projects : projects ~ own) ~ NoteScope("worker", "The imported worker (personal)");
    }

    // The memories a scope holds now, by key; none for the worker still to be made.
    private Memory[string] held(StaffId by, string scopeName)
    {
        Memory[string] now;
        if (scopeName == "worker") return now;
        if (!scopeName.strip.length || scopeName.length > 120) fail(NO_SCOPE);
        foreach (m; company.memories.list(company.memories.scopeOf(company.org.staff(by), scopeName, true).owner)) now[m.key] = m;
        return now;
    }

    private NoteRow[] compared(StaffId by, string scopeName, Notes found)
    {
        const now = held(by, scopeName);
        NoteRow[] rows;
        foreach (n; found.notes)
        {
            const was = n.key in now;
            rows ~= NoteRow(n.file, Nullable!string(n.key), n.summary, n.value.jsLength, n.type,
                was is null ? NoteStatus.new_ : was.value == n.value && was.summary == n.summary ? NoteStatus.same : NoteStatus.update);
        }
        foreach (s; found.skipped) rows ~= NoteRow(s.file, Nullable!string.init, "", 0, Nullable!string.init, NoteStatus.skip, Nullable!string(s.reason));
        return rows;
    }

    // Write the chosen memories into a scope, all or none. One that is there already as it is stays untouched.
    private NotesTaken keep(StaffId by, string scopeName, const Notes found, const string[] keys)
    {
        return company.db.tx({
            const me = company.org.staff(by), target = company.memories.scopeOf(me, scopeName, true);
            const now = held(by, scopeName);
            auto done = NotesTaken(target.name);
            foreach (n; found.notes)
            {
                if (!keys.canFind(n.key)) continue;
                const was = n.key in now;
                if (was !is null && was.value == n.value && was.summary == n.summary)
                {
                    done.unchanged ~= n.key;
                    continue;
                }
                company.memories.set(me, scopeName, n.key, n.value, Nullable!string(n.summary));
                (was is null ? done.added : done.updated) ~= n.key;
            }
            return done;
        });
    }

    /// The memories a client keeps for a session's working folder, compared with what a scope holds; without one, with the likeliest.
    SessionNotes sessionNotes(StaffId by, string accountName, string cwd, string position, string scopeName = null)
    {
        if (!cwd.isAbsolute) fail("Choose a Claude session first.");
        const profile = profileOf(notesAccount(by, accountName));
        auto shown = SessionNotes(Nullable!string.init, scopeName, noteScopes(position));
        if (!scopeName.length) shown.scope_ = shown.scopes[0].scope_;
        else if (!shown.scopes.any!(s => s.scope_ == scopeName)) fail(NO_SCOPE);
        const folder = noteFolderFor(profile, cwd);
        if (!folder.length) return shown;
        shown.folder = folder;
        shown.rows = compared(by, shown.scope_, readNotes(profile, folder));
        return shown;
    }

    /// The folders of memories an account's client keeps, those of folders a project is worked on in first.
    ProjectNotes[] noteFolders(StaffId by, string accountName, string project)
    {
        import std.algorithm : sort;
        import std.uni : icmp;

        const profile = profileOf(notesAccount(by, accountName));
        const p = company.projects.get(project);
        company.memories.scopeOf(company.org.staff(by), "P:" ~ p.slug, true);
        string[2][string] likely; // a path and what it is to the project, by the folder it would have
        void add(string path, string why)
        {
            const folder = folderName(path).toLower;
            if (path.length && folder !in likely) likely[folder] = [path, why];
        }

        foreach (path; company.workdirs.configured("projects", p.id.value)) add(path, "project folder");
        foreach (row; company.db.all("SELECT w.path, p.slug FROM position_workdirs w JOIN positions p ON p.id=w.position_id WHERE p.project_id=? AND p.deleted_at IS NULL ORDER BY p.id,w.sort_order", p.id))
            add(row["path"].get!string, row["slug"].get!string ~ " folder");
        foreach (row; company.db.all("SELECT workdirs FROM tickets WHERE project_id=? AND workdirs IS NOT NULL ORDER BY id DESC LIMIT 200", p.id))
            try
                foreach (path; deserializeJson!(string[])(row["workdirs"].get!string)) add(path, "ticket folder");
            catch (Exception) {}
        // A session taken in counts where its role or its ticket is the project's.
        foreach (row; company.db.all("SELECT DISTINCT s.launch_cwd, st.handle FROM sessions s JOIN staff st ON st.id=s.staff_id LEFT JOIN positions p ON p.id=s.position_id
            LEFT JOIN tickets t ON t.id=s.ticket_id WHERE s.import_provider='claude' AND s.launch_cwd IS NOT NULL AND (p.project_id=? OR t.project_id=?) ORDER BY s.id DESC LIMIT 200", p.id, p.id))
            add(row["launch_cwd"].get!string, "imported @" ~ row["handle"].get!string);

        ProjectNotes[] shown;
        foreach (f; .noteFolders(profile))
        {
            auto of = f.folder.toLower in likely;
            shown ~= of is null ? ProjectNotes(f.folder, f.count) : ProjectNotes(f.folder, f.count, Nullable!string((*of)[0]), Nullable!string((*of)[1]));
        }
        shown.sort!((a, b) => a.path.isNull != b.path.isNull ? !a.path.isNull : icmp(a.folder, b.folder) < 0);
        return shown;
    }

    /// What taking a folder of memories into a scope would do.
    NotesPreview previewNotes(StaffId by, string accountName, string folder, string scopeName)
    {
        const profile = profileOf(notesAccount(by, accountName));
        if (scopeName == "worker") fail(NO_SCOPE);
        auto rows = compared(by, scopeName, readNotes(profile, folder));
        return NotesPreview(folder, company.memories.scopeOf(company.org.staff(by), scopeName, true).name, rows);
    }

    /// Take the chosen memories of a folder into a scope.
    NotesTaken takeNotes(StaffId by, string accountName, string folder, string scopeName, const string[] keys)
    {
        const profile = profileOf(notesAccount(by, accountName));
        if (scopeName == "worker") fail(NO_SCOPE);
        return keep(by, scopeName, readNotes(profile, folder), keys);
    }

    // What the client of an account is run with: read here, since the database is only for the thread that asks.
    private string[string] environmentOf(const Account a) => company.accounts.environment(Nullable!Account(cast() a));

    private External[] listNow(const Account account, string only = null)
    {
        External[] rows;
        auto env = environmentOf(account);
        try rows = apart(() => lister(account, env, only));
        catch (HeadcountError e) throw e;
        catch (Exception) fail(LIST_FAILED);
        // What was read from a sign-in that changed meanwhile belongs to neither.
        if (nativeProfile(company.accounts.get(account.name)) != nativeProfile(account)) fail(IMPORT_PROFILE_CHANGED);
        return rows;
    }

    /// The sessions of an account that may be taken in, asked of its client now.
    Offered[] list(StaffId by, string name, string query = null, bool groupTitles = false)
    {
        const account = chosen(by, name);
        return pick(eligible(account, listNow(account)), query, groupTitles);
    }

    /// A listing that answers at once from what was last found.
    static struct Cached
    {
        Offered[] sessions;
        bool refreshing;
        string refresh_error;
    }

    /**
     * The sessions of an account from what its client was last found to hold, without waiting for it. `refresh`
     * asks the client again, on a thread of its own; so does the first listing of an account. Whoever asks
     * meanwhile shares the one asking.
     */
    Cached cached(StaffId by, string name, string query = null, bool groupTitles = false, bool refresh = false)
    {
        const account = chosen(by, name);
        const profile = nativeProfile(account);
        External[] rows;
        Cached answer;
        synchronized (guard)
        {
            auto found = account.id in snapshots;
            Snapshot snapshot = found is null ? null : *found;
            if (snapshot is null || snapshot.profile != profile)
            {
                snapshot = new Snapshot;
                snapshot.profile = profile;
                snapshots[account.id] = snapshot;
            }
            if (!snapshot.refreshing && (refresh || (!snapshot.listed && !snapshot.error.length)))
            {
                snapshot.refreshing = true;
                snapshot.error = null;
                auto ask = lister;
                auto env = environmentOf(account);
                const a = account;
                const label = "[session-import] " ~ company.context.id ~ "/" ~ account.name;
                auto told = log;
                void said(string line)
                {
                    if (told !is null) told(line);
                }
                background({
                    External[] listed;
                    string error;
                    // A failure the server did not report itself, such as a client slow to start, is tried once more
                    // in the same refresh, so that everyone asking meanwhile still shares it.
                    foreach (attempt; 1 .. REFRESH_ATTEMPTS + 1)
                    {
                        import core.time : MonoTime;

                        const began = MonoTime.currTime;
                        long took() => (MonoTime.currTime - began).total!"msecs";
                        error = null;
                        try
                        {
                            listed = ask(a, env, null);
                            if (attempt > 1) said(label ~ ": listing recovered on attempt " ~ attempt.to!string ~ " in " ~ took().to!string ~ " ms");
                            break;
                        }
                        catch (HeadcountError e)
                        {
                            error = e.msg;
                            break;
                        }
                        catch (Throwable t)
                        {
                            error = LIST_FAILED;
                            // Only where and how it stopped is logged: nothing of a session, nor of what the client said.
                            const detail = cast(ListingStopped) t ? t.msg : "failed after " ~ took().to!string ~ " ms (" ~ typeid(t).name ~ ")";
                            said(label ~ ": listing attempt " ~ attempt.to!string ~ " of " ~ REFRESH_ATTEMPTS.to!string ~ " " ~ detail
                                ~ (attempt == REFRESH_ATTEMPTS ? "; giving up" : "; retrying"));
                        }
                    }
                    synchronized (guard)
                    {
                        if (error.length) snapshot.error = error;
                        else
                        {
                            snapshot.rows = listed;
                            snapshot.listed = true;
                        }
                        snapshot.refreshing = false;
                    }
                });
            }
            rows = snapshot.rows;
            answer.refreshing = snapshot.refreshing;
            answer.refresh_error = snapshot.error;
        }
        answer.sessions = pick(eligible(account, rows), query, groupTitles);
        return answer;
    }

    private void settle(long session, string nid, bool committed) nothrow
    {
        if (!session) return;
        try company.records.finishImport(session, nid, committed);
        catch (Exception) {}
    }

    /// What taking a session in made.
    static struct Taken
    {
        string worker, session; /// "@handle", "S-n"
        @embedNullable Nullable!Json memories; /// what became of the memories asked for with it
    }

    /**
     * Take a session in: hire a worker into a role, give them the folder the session was run in where it can
     * be granted, and queue their first session with the session's history in its record.
     */
    Taken take(StaffId by, Taking p)
    {
        const account = chosen(by, p.account);
        if (nativeProfile(account) != p.profile) fail(IMPORT_PROFILE_CHANGED);
        const key = account.provider ~ "/" ~ p.id;
        synchronized (guard)
        {
            if (key in taking) fail("This session is already being imported.");
            taking[key] = true;
        }
        scope (exit) synchronized (guard) taking.remove(key);

        const rows = listNow(account, p.id);
        auto offered = eligible(account, rows, p.id);
        if (!offered.length || offered[0].cwd != p.cwd || offered[0].launch != p.launch) fail(SOURCE_CHANGED);
        auto row = offered[0];
        auto backend = backendOf(account);
        // Read before anything is made, so that what cannot be taken in stops the import.
        Notes notes;
        if (!p.memories.isNull)
        {
            const into = p.memories.get.scope_;
            if (!backend.keepsProjectNotes) fail("Only Claude sessions have project memories to import.");
            if (!noteScopes(p.position).any!(s => s.scope_ == into)) fail(NO_SCOPE);
            held(by, into);
            const folder = noteFolderFor(profileOf(account), row.cwd);
            if (!folder.length) fail("The session folder has no Claude memories any more. Reload the list before importing.");
            notes = readNotes(profileOf(account), folder);
        }
        AgentBackend.Told told;
        if (backend.tellsSessions)
        {
            auto env = environmentOf(account);
            try told = apart(() => teller(account, env, p.id));
            catch (HeadcountError e) throw e;
            catch (Exception) fail("Could not read the selected " ~ backend.label ~ " session. Check the runtime installation and source session.");
            if (row.model.isNull && told.model.length) row.model = told.model;
        }
        // Its transcript: where the listing said, else where the backend keeps the sessions of that folder.
        string file = rows.filter!(x => x.id == p.id).front.file;
        if (!file.length && !backend.tellsSessions)
        {
            import headcount.agent : profileDir;

            auto kept = backend.transcripts(p.id, row.cwd, account.kind == AccountKind.profile ? profileDir(account) : backend.defaultProfileDir());
            if (kept.files.length) file = kept.files[0];
        }
        auto parts = file.length ? apart(() => backend.captured(file)) : null;
        const(string)[] entries = parts.length ? parts[0].entries : told.entries;
        // A session that was itself forked holds only what came after: its history is in the sessions before it.
        AgentBackend.Earlier[] earlier;
        if (file.length)
        {
            import headcount.agent : profileDir;

            try earlier = apart(() => backend.earlier(file, profileDir(account), p.id));
            catch (HeadcountError e) throw e;
            catch (Exception e) fail(e.msg);
        }
        if (!entries.length) fail("The session's conversation history could not be read.");
        const cwd = row.launch == Launch.original ? row.cwd : null;

        string[long] marked; // the records being written, each with the backend session it holds
        bool committed;
        // A note that cannot be cleared is left behind, and the next start clears it.
        scope (exit)
            foreach (session, as; marked) settle(session, as, committed);
        void begin(long session, string as)
        {
            if (company.records.size(session)) fail("A record already exists for S-" ~ session.to!string ~ ".");
            company.records.beginImport(session, as);
            marked[session] = as;
        }

        // What was waited for may have taken long enough for any of this to have changed.
        void unchanged()
        {
            const now = chosen(by, p.account);
            if (now.id != account.id || nativeProfile(now) != p.profile) fail(IMPORT_PROFILE_CHANGED);
            auto still = eligible(now, rows, p.id);
            if (!still.length || still[0].cwd != p.cwd || still[0].launch != p.launch) fail(SOURCE_CHANGED);
        }

        auto taken = company.db.tx({
            unchanged();
            const manager = company.org.staff(by), pos = company.org.position(p.position);
            // Pool workers report to whoever brought them in; someone in a standing role reports to the roles above it.
            const pool = pos.kind == PositionKind.worker;
            Hire hire = {handle: p.handle, name: p.name, kind: StaffKind.agent, position: pos.slug, by: by};
            if (pool) hire.manager = manager.handle;
            const worker = company.org.hire(hire);
            StaffPatch patch = {account: Nullable!string(account.name), model: Nullable!string(row.model.get(""))};
            company.org.set(worker.handle, patch);
            if (cwd.length) company.workdirs.save(by, WorkdirScope.worker, worker.handle, Json([Json(cwd)]), Json(0));
            // Each earlier session becomes an ended session of the worker's, holding its part of the history. It cannot
            // be resumed and does not make the worker the owner of the session it was read from.
            long[] before;
            foreach (e; earlier)
            {
                const when = e.at.length ? e.at : now();
                const old = company.db.insert("INSERT INTO sessions (staff_id,position_id,status,runtime,account_id,import_ancestor,created_at,updated_at,ended_at) "
                    ~ "VALUES (?,?,'done',?,?,1,?,?,?)", worker.id, pos.id, account.provider, account.id, when, when, when);
                begin(old, e.nid);
                company.records.addEntries(old, account.provider, e.nid, e.entries);
                before ~= old;
            }
            // The session that carries on is the newest.
            const sid = company.sessions.queue(worker.id, "Prepare the imported session.", Queue(position: pos.slug));
            const reportsTo = company.org.managersOf(worker).map!(m => "@" ~ m.handle).array;
            import std.array : join;
            import std.path : buildPath;

            const home = buildPath(company.context.homesDir, "S-" ~ sid.to!string ~ "-" ~ worker.handle);
            const prompt = ["You were imported into Headcount as @" ~ worker.handle ~ ", " ~ (pool ? "in the " ~ pos.title ~ " pool" : "as " ~ pos.title)
                ~ (reportsTo.length ? ", reporting to " ~ reportsTo.join(" and ") : "") ~ ".",
                "Headcount MCP tools are active. Your plain-text replies do not go directly to the user. Use Headcount conversations for messages.",
                "Your Headcount home is " ~ home ~ ".",
                cwd.length ? "Your original working directory is " ~ cwd ~ ". You can stay there if your state needs it. If a move would help, discuss moving the working set into your Headcount home or a worktree first."
                    : "This session will work from its Headcount home.",
                "Keep your prior context. Confirm readiness with rest_note and wait for instructions."].join(" ");

            // The history goes into the record under a session of the backend that is the worker's own where the
            // backend can make one of it, and otherwise under the original's name, to be given to a new one.
            auto own = backend.branched(entries);
            const nid = own.session.length ? own.session : p.id;
            begin(sid.value, nid);
            company.records.addEntries(sid.value, account.provider, nid, own.session.length ? own.entries : entries);
            if (before.length) company.records.markAncestors(sid.value, nid, earlier.map!(e => Segment(account.provider, e.nid)).array, before);
            if (!company.records.history(sid.value, nid, true, true).length) fail("The session's conversation history could not be read.");
            auto state = Json(["explicit": Json(true)]);
            if (row.model.isNull) state["backend_default"] = true;
            // A session of the worker's own is the company's to put away when the worker retires.
            if (own.session.length && backend.archives)
                company.db.run("INSERT INTO native_threads (runtime,thread_id,session_id,staff_id,account_id,profile,created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(profile, thread_id) DO NOTHING",
                    account.provider, nid, sid, worker.id, account.id, p.profile, now());
            if (own.session.length)
                company.records.mark(sid.value, Json(["type": Json("segment"), "runtime": Json(account.provider), "nid": Json(nid),
                    "model": row.model.isNull ? Json(null) : Json(row.model.get), "account": Json(account.name), "cwd": cwd.length ? Json(cwd) : Json(null)]).toString);
            else
                state["seed"] = Json(["from_nid": Json(nid), "mode": Json(backend.carried(company.records.lineage(sid.value, nid), false).length ? "raw" : "translated")]);
            // The effort it was last run at is history, not a request: kept only while the model still offers it.
            const effort = !row.effort.isNull && row.effort.get.length
                && company.runtimes.effortSupported(Nullable!Account(account), row.model, row.effort.get, account.provider, row.model.isNull) ? row.effort : Nullable!string.init;
            company.db.run("UPDATE sessions SET account_id=?, runtime=?, model=?, effort=?, import_source=?, import_provider=?, import_profile=?, import_pending=0, "
                ~ "sdk_session_id=?, import_fork=?, import_account_id=?, launch_cwd=?, prompt=?, switch_json=? WHERE id=?",
                account.id, account.provider, row.model, effort, p.id, account.provider, p.profile,
                own.session.length ? Nullable!string(nid) : Nullable!string.init, own.session.length ? Nullable!string(nid) : Nullable!string.init,
                own.session.length ? Nullable!AccountId(account.id) : Nullable!AccountId.init, cwd.length ? Nullable!string(cwd) : Nullable!string.init, prompt, state.toString, sid);
            return Taken("@" ~ worker.handle, "S-" ~ sid.to!string);
        });
        committed = true;
        if (!p.memories.isNull)
        {
            const into = p.memories.get.scope_ == "worker" ? taken.worker : p.memories.get.scope_;
            // The worker is made by now: what went wrong is told, and the memories can be taken in from the project's settings.
            try taken.memories = toWire(keep(by, into, notes, p.memories.get.keys));
            catch (Exception e) taken.memories = Json(["scope": Json(into), "error": Json(e.msg)]);
        }
        return taken;
    }
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir;
    import std.path : buildPath;

    import headcount.company : testCompany, testPosition;
    import headcount.company.accounts : AccountSpec;
    import headcount.company.context : CompanyContext;
    import headcount.company.sessions : switchState;

    const root = buildPath(tempDir, "headcount-imports-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    const work = buildPath(root, "work"), gone = buildPath(root, "gone");
    mkdirRecurse(work);
    auto company = testCompany();
    scope (exit) company.close();
    company.db.context = new CompanyContext(buildPath(root, "company"), "main");
    mkdirRecurse(company.context.homesDir);
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder")).id;
    foreach (provider; ["claude", "codex"])
    {
        AccountSpec spec = {name: provider ~ "-main", provider: provider, kind: AccountKind.profile, value: buildPath(root, "profiles", provider)};
        company.accounts.define(spec);
    }
    auto imports = company.imports;
    const claude = company.accounts.get("claude-main"), codex = company.accounts.get("codex-main");

    // Only a human manager lists or takes in; the accounts offered are those whose client can be asked.
    assert(collectExceptionMsg(imports.accounts(ada)) == "Only a human manager can import external sessions.");
    auto accounts = imports.accounts(manu);
    assert(accounts.length == 2 && accounts[0]["runtime"] == "Claude Code" && accounts[1]["provider"] == "codex");
    assert(collectExceptionMsg(imports.list(manu, "nobody")) == "Choose a runnable account with a session profile.");

    // What a client holds, as two transcripts on disk.
    const transcript = buildPath(root, "abc.jsonl"), rollout = buildPath(root, "rollout.jsonl");
    {
        import std.file : write;

        write(transcript, `{"type":"user","uuid":"u1","sessionId":"abc","cwd":"x","message":{"role":"user","content":"Fix the login page"}}` ~ "\n"
            ~ `{"type":"assistant","uuid":"a1","parentUuid":"u1","sessionId":"abc","message":{"role":"assistant","model":"claude-opus-5-5","content":[{"type":"text","text":"Done"}]}}` ~ "\n");
        write(rollout, `{"timestamp":"2026-12-01T00:00:00.000Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Port the store"}]}}` ~ "\n"
            ~ `{"timestamp":"2026-12-01T00:00:01.000Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Ported"}]}}` ~ "\n");
    }
    External[] held = [External("abc", "Fix the login page", work, "claude-opus-5-5", null, 2000, transcript), External("old", "Fix the login page", gone, null, null, 1000, transcript),
        External("mine", "In a home", buildPath(company.context.homesDir, "S-1-ada"), null, null, 500, transcript), External("rel", "Relative", "work", null, null, 400, transcript)];
    size_t asked;
    imports.lister = (const Account a, string[string] env, string only) {
        asked++;
        return a.provider == "claude" ? held.dup : [External("019-t", "Port the store", gone, "gpt-6.3-astra", "high", 3000, rollout)];
    };

    // A session run in a worker's home, or nowhere that can be named, is not offered; a folder that is gone means it runs from the worker's home.
    auto listed = imports.list(manu, "claude-main");
    assert(listed.length == 2 && listed[0].id == "abc" && listed[0].launch == Launch.original && listed[0].profile == nativeProfile(claude) && listed[1].launch == Launch.home);
    assert(imports.list(manu, "claude-main", null, true).length == 1 && imports.list(manu, "claude-main", "GONE").length == 1 && imports.list(manu, "claude-main", "nothing").length == 0);

    // The listing that answers at once asks on a thread of its own, once however many ask, and again when told to.
    const before = asked;
    auto first = imports.cached(manu, "codex-main");
    foreach (_; 0 .. 200)
    {
        if (!first.refreshing) break;
        Thread.sleep(10.msecs);
        first = imports.cached(manu, "codex-main");
    }
    assert(!first.refreshing && first.sessions.length == 1 && first.sessions[0].id == "019-t" && asked == before + 1 && !first.refresh_error.length);
    assert(imports.cached(manu, "codex-main").sessions.length == 1 && asked == before + 1);

    // A refresh that fails is tried once more before anyone is told, and each failure is logged by where it stopped alone.
    import std.algorithm : endsWith, startsWith;

    string[] logged;
    imports.log = (string line) { synchronized (imports.guard) logged ~= line; };
    auto usual = imports.lister;
    size_t failures = 1;
    imports.lister = (const Account a, string[string] env, string only) {
        if (failures)
        {
            failures--;
            throw new ListingStopped("initialize", "deadline", 15_000, 0, 0);
        }
        return usual(a, env, only);
    };
    Imports.Cached again(size_t fail)
    {
        failures = fail;
        auto got = imports.cached(manu, "codex-main", null, false, true);
        foreach (_; 0 .. 200)
        {
            if (!got.refreshing) break;
            Thread.sleep(10.msecs);
            got = imports.cached(manu, "codex-main");
        }
        return got;
    }

    auto recovered = again(1);
    assert(!recovered.refreshing && !recovered.refresh_error.length && recovered.sessions.length == 1 && logged.length == 2);
    assert(logged[0] == "[session-import] main/codex-main: listing attempt 1 of 2 stopped at initialize by deadline after 15000 ms (0 pages, 0 rows read); retrying"
        && logged[1].startsWith("[session-import] main/codex-main: listing recovered on attempt 2 in "));
    logged = null;
    auto failed = again(2);
    assert(failed.refresh_error == LIST_FAILED && failed.sessions.length == 1 && logged.length == 2 && logged[1].endsWith("; giving up"));
    imports.lister = usual;

    // Taking in a Claude session: a worker, their folder, and a session whose record holds the history under a session of the worker's own.
    Taking wanted = {position: "coder", name: "Bea", handle: "bea", account: "claude-main", id: "abc", profile: nativeProfile(claude), cwd: listed[0].cwd, launch: Launch.original};
    auto stale = wanted;
    stale.profile = "0000";
    assert(collectExceptionMsg(imports.take(manu, stale)) == IMPORT_PROFILE_CHANGED);
    stale = wanted;
    stale.launch = Launch.home;
    assert(collectExceptionMsg(imports.take(manu, stale)) == "The source session or working folder changed. Reload the list before importing.");
    const taken = imports.take(manu, wanted);
    assert(taken.worker == "@bea" && taken.session.length);
    const bea = company.org.staff("bea");
    const s = company.sessions.get(SessionId(taken.session[2 .. $].to!long));
    assert(s.status == SessionStatus.queued && s.runtime.get == "claude" && s.model.get == "claude-opus-5-5" && s.import_source.get == "abc" && s.launch_cwd.get == listed[0].cwd);
    assert(!s.sdk_session_id.isNull && s.sdk_session_id.get != "abc" && s.import_fork.get == s.sdk_session_id.get && s.prompt.get.canFind("You were imported into Headcount as @bea, in the Coder pool, reporting to @manu."));
    auto history = company.records.history(s.id.value, s.sdk_session_id.get);
    assert(history.length == 2 && history[0].content == "Fix the login page" && history[1].content == "Done");
    assert(company.records.lines(s.id.value).filter!(l => l.src == "claude").all!(l => l.e["sessionId"].str == s.sdk_session_id.get));
    assert(company.workdirs.additional(s).canFind(listed[0].cwd) && switchState(s)["explicit"] == true && company.org.managersOf(bea)[0].id == manu);
    // It is the company's own now, and is not offered again.
    assert(imports.list(manu, "claude-main").map!(o => o.id).array == ["old"] && collectExceptionMsg(imports.take(manu, wanted)) == "The source session or working folder changed. Reload the list before importing.");

    // Taking in a Codex thread whose folder is gone: it runs from home, and its first turn is given the history as the client wrote it.
    Taking thread = {position: "coder", name: "Cy", handle: "cy", account: "codex-main", id: "019-t", profile: nativeProfile(codex), cwd: gone, launch: Launch.home};
    const other = company.sessions.get(SessionId(imports.take(manu, thread).session[2 .. $].to!long));
    assert(other.runtime.get == "codex" && other.sdk_session_id.isNull && other.launch_cwd.isNull && other.model.get == "gpt-6.3-astra" && other.prompt.get.canFind("This session will work from its Headcount home."));
    assert(switchState(other)["seed"]["from_nid"] == "019-t" && switchState(other)["seed"]["mode"] == "raw" && company.records.history(other.id.value, "019-t").length == 2);
    // The effort it was saved with is no longer offered for its model, so it takes the default.
    assert(company.db.get("SELECT effort FROM sessions WHERE id=?", other.id)["effort"].type == Json.Type.null_);
    // A thread that was forked holds only what came after the fork. What came before is taken in as an ended session of
    // the worker's, and the session that carries on is given both.
    {
        import std.file : write;

        const day = buildPath(root, "profiles", "codex", "sessions", "2026", "12", "20");
        mkdirRecurse(day);
        const kept = `{"type":"session_meta","ordinal":0,"payload":{"id":"019-p","timestamp":"2026-12-19T01:00:00Z"}}` ~ "\n"
            ~ `{"type":"response_item","ordinal":1,"payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Before the fork"}]}}` ~ "\n";
        write(buildPath(day, "rollout-2026-12-19T01-00-00-019-p.jsonl"), kept ~ `{"type":"response_item","ordinal":2,"payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Not this"}]}}` ~ "\n");
        const forked = buildPath(day, "rollout-2026-12-20T01-00-00-019-f.jsonl");
        write(forked, `{"type":"session_meta","ordinal":0,"payload":{"id":"019-f","history_mode":"paginated","history_base":{"thread_id":"019-p","end_ordinal_exclusive":2,"end_byte_offset":`
            ~ kept.length.to!string ~ "}}}\n" ~ `{"type":"response_item","ordinal":1,"payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"After the fork"}]}}` ~ "\n");
        imports.lister = (const Account a, string[string] env, string only) => [External("019-f", "Forked", gone, "gpt-6.3-astra", null, 1, forked)];
        Taking fork = {position: "coder", name: "Di", handle: "di", account: "codex-main", id: "019-f", profile: nativeProfile(codex), cwd: gone, launch: Launch.home};
        const active = company.sessions.get(SessionId(imports.take(manu, fork).session[2 .. $].to!long));
        auto old = company.db.get("SELECT id, status, runtime, created_at, ended_at FROM sessions WHERE staff_id=? AND import_ancestor=1", active.staff_id);
        assert(old["id"].get!long < active.id.value && old["status"] == "done" && old["runtime"] == "codex" && old["created_at"] == "2026-12-19T01:00:00.000Z");
        assert(company.records.history(old["id"].get!long, "019-p").map!(t => t.content).array == ["Before the fork"]);
        assert(company.records.history(active.id.value, "019-f").map!(t => t.content).array == ["After the fork"]);
        assert(company.records.history(active.id.value, "019-f", true, true).map!(t => t.content).array == ["Before the fork", "After the fork"]);
        assert(switchState(active)["seed"]["from_nid"] == "019-f" && active.import_ancestor == 0);
        // A history that cannot be read as the thread names it leaves nothing behind.
        write(forked, `{"type":"session_meta","ordinal":0,"payload":{"id":"019-f","history_mode":"paginated","history_base":{"thread_id":"019-gone","end_ordinal_exclusive":2,"end_byte_offset":9}}}` ~ "\n");
        company.db.run("UPDATE sessions SET import_source=NULL WHERE id=?", active.id);
        fork.handle = "ed";
        const had = company.db.get("SELECT COUNT(*) AS n FROM sessions")["n"].get!long;
        assert(collectExceptionMsg(imports.take(manu, fork)) == "Codex fork source rollout is unavailable." && company.db.get("SELECT COUNT(*) AS n FROM sessions")["n"].get!long == had);
    }
    // What waits for a client is handed to another thread, and what went wrong there is told here.
    {
        static size_t handed;
        aside = (job) { handed++; job(); };
        scope (exit) aside = null;
        imports.lister = delegate External[](const Account a, string[string] env, string only) { throw new Exception("secret"); };
        assert(collectExceptionMsg(imports.list(manu, "codex-main")) == LIST_FAILED && handed == 1);
    }
    // A client that keeps no transcript is asked for the history.
    {
        AccountSpec spec = {name: "gemini-main", provider: "gemini", kind: AccountKind.machine};
        company.accounts.define(spec);
        imports.lister = (const Account a, string[string] env, string only) => [External("g-1", "Port it", work, null, null, 2, null), External("g-2", "Elsewhere", gone, null, null, 1, null)];
        imports.teller = (const Account a, string[string] env, string id) => AgentBackend.Told([`{"role":"user","kind":"text","text":"Port it"}`, `{"role":"assistant","kind":"text","text":"Ported"}`], "gemini-4-neon-high");
        const rows = imports.list(manu, "gemini-main");
        assert(rows.length == 2 && rows[0].launch == Launch.original && rows[1].launch == Launch.home);
        Taking wants(const Offered o, string handle) => Taking("coder", handle, handle, "gemini-main", o.id, o.profile, o.cwd, o.launch);
        foreach (i, handle; ["fay", "gus"])
        {
            // Its first turn has the client copy the original, or is given the history.
            const g = company.sessions.get(SessionId(imports.take(manu, wants(rows[i], handle)).session[2 .. $].to!long));
            assert(g.runtime.get == "gemini" && g.sdk_session_id.isNull && g.import_fork.isNull && g.import_source.get == rows[i].id && g.import_profile.get == rows[i].profile && g.model.get == "gemini-4-neon-high");
            assert(switchState(g)["seed"] == Json(["from_nid": Json(rows[i].id), "mode": Json("translated")]) && company.records.history(g.id.value, rows[i].id).map!(t => t.content).array == ["Port it", "Ported"]);
            assert(g.launch_cwd.get("") == (i ? "" : rows[0].cwd));
        }
        assert(!imports.list(manu, "gemini-main").length);
        // The client is waited for on another thread, which is given all it needs, while others use the database here. What
        // has changed by then stops the import, and nothing of it is left.
        {
            import core.sync.semaphore : Semaphore;
            import std.file : rename;

            static void delegate() meanwhile;
            static size_t waits;
            aside = (job) {
                auto done = new Semaphore;
                background({ scope (exit) done.notify(); job(); });
                if (++waits == 2) meanwhile();
                assert(done.wait(20.seconds));
            };
            scope (exit) aside = null;
            const here = Thread.getThis.id;
            auto told = imports.teller;
            scope (exit) imports.teller = told;
            auto changed = new Semaphore;
            imports.lister = (const Account a, string[string] env, string only) => [External("g-4", "Fourth", work, null, null, 2, null)];
            imports.teller = (const Account a, string[string] env, string id) {
                assert(Thread.getThis.id != here && env.length && changed.wait(20.seconds));
                return told(a, env, id);
            };
            const row = imports.list(manu, "gemini-main")[0];
            string taking(string handle, void delegate() change)
            {
                waits = 0;
                meanwhile = { change(); changed.notify(); };
                return collectExceptionMsg(imports.take(manu, wants(row, handle)));
            }

            long all() => company.db.get("SELECT (SELECT COUNT(*) FROM sessions) + (SELECT COUNT(*) FROM staff) AS n")["n"].get!long;
            const had = all;
            assert(taking("ivy", { company.db.run("UPDATE staff SET status='retired' WHERE id=?", manu); }) == "Only a human manager can import external sessions.");
            company.db.run("UPDATE staff SET status='active' WHERE id=?", manu);
            assert(taking("ivy", { company.db.run("UPDATE accounts SET disabled_at=? WHERE name='gemini-main'", now()); }) == "Choose a runnable account with a session profile.");
            company.db.run("UPDATE accounts SET disabled_at=NULL WHERE name='gemini-main'");
            assert(taking("ivy", { rename(work, work ~ "-moved"); }) == SOURCE_CHANGED);
            rename(work ~ "-moved", work);
            assert(taking("cy", {}) == "Handle @cy is taken" && all == had);
            // Other changes to the accounts meanwhile do no harm.
            assert(taking("ivy", {
                foreach (i; 0 .. 20)
                {
                    AccountSpec more = {name: "more-" ~ i.to!string, provider: "claude", kind: AccountKind.profile, value: buildPath(root, "profiles", "more")};
                    company.accounts.define(more);
                    assert(company.accounts.all.length > i);
                }
            }) is null && all == had + 2);
        }
        // What the client said when it could not is not shown.
        imports.lister = (const Account a, string[string] env, string only) => [External("g-3", "Third", work, null, null, 2, null)];
        imports.teller = delegate AgentBackend.Told(const Account a, string[string] env, string id) { throw new Exception("secret"); };
        assert(collectExceptionMsg(imports.take(manu, wants(imports.list(manu, "gemini-main")[0], "hal"))) == "Could not read the selected Gemini session. Check the runtime installation and source session.");
    }
    // A handle that is taken leaves nothing behind.
    thread.id = "019-u";
    imports.lister = (const Account a, string[string] env, string only) => [External("019-u", "Another", gone, null, null, 1, rollout)];
    const sessions = company.db.get("SELECT COUNT(*) AS n FROM sessions")["n"].get!long;
    assert(collectExceptionMsg(imports.take(manu, thread)) == "Handle @cy is taken" && company.db.get("SELECT COUNT(*) AS n FROM sessions")["n"].get!long == sessions);
}

// The memories a client keeps for a project: found, compared with what is held, and taken in.
unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import std.uuid : randomUUID;

    import headcount.company : testCompany, testPosition;
    import headcount.company.accounts : AccountSpec;

    const root = buildPath(canonical(tempDir), "headcount-notes-in-" ~ randomUUID().toString[0 .. 8]), repo = buildPath(root, "repo");
    scope (exit) if (exists(root)) rmdirRecurse(root);
    mkdirRecurse(repo);
    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    testPosition(company, "lead", "Lead", PositionId.init, "standing", true);
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "lead")).id;
    const server = company.db.insert("INSERT INTO projects (slug,name,created_at,updated_at) VALUES ('server','Server',?,?)", now(), now());
    foreach (name; ["main", "other"])
    {
        mkdirRecurse(buildPath(root, name));
        AccountSpec spec = {name: name, provider: "claude", kind: AccountKind.profile, value: buildPath(root, name)};
        company.accounts.define(spec);
    }
    const folder = folderName(repo), dir = buildPath(root, "main", "projects", folder, "memory");
    mkdirRecurse(dir);
    write(buildPath(dir, "deploy.md"), "---\nname: deploy\ndescription: Ship it\n---\nRun the release.\n");
    write(buildPath(dir, "style.md"), "Tabs, not spaces.\n");
    write(buildPath(dir, "empty.md"), "\n");
    auto imports = company.imports;

    // Only a human manager reads them, from an account whose client keeps them.
    assert(collectExceptionMsg(imports.noteFolders(ada, "main", "server")) == "Only a human manager can import external sessions.");
    assert(collectExceptionMsg(imports.noteFolders(manu, "nobody", "server")) == "Choose a runnable Claude account.");

    // A folder the project is worked on in comes with what it is; another account's are its own.
    assert(imports.noteFolders(manu, "main", "server") == [ProjectNotes(folder, 3)] && imports.noteFolders(manu, "other", "server").length == 0);
    company.db.run("UPDATE projects SET additional_workdirs=? WHERE id=?", Json([Json(repo)]).toString, server);
    assert(imports.noteFolders(manu, "main", "server") == [ProjectNotes(folder, 3, Nullable!string(repo), Nullable!string("project folder"))]);

    auto rows = imports.previewNotes(manu, "main", folder, "P:server").rows;
    assert(rows.map!(r => r.status).array == [NoteStatus.new_, NoteStatus.new_, NoteStatus.skip] && rows[2].reason.get == "empty body" && rows[0].summary == "Ship it");
    auto done = imports.takeNotes(manu, "main", folder, "P:server", ["deploy", "style"]);
    assert(done == NotesTaken("P:server", ["deploy", "style"]));
    assert(company.memories.get(company.org.staff(manu), "P:server", "deploy").value == "Run the release.");
    // Taken in again nothing changes, and only what was changed since is updated.
    assert(imports.takeNotes(manu, "main", folder, "P:server", ["deploy", "style"]) == NotesTaken("P:server", null, null, ["deploy", "style"]));
    write(buildPath(dir, "style.md"), "Spaces, not tabs.\n");
    assert(imports.previewNotes(manu, "main", folder, "P:server").rows[1].status == NoteStatus.update);
    assert(imports.takeNotes(manu, "main", folder, "P:server", ["style"]) == NotesTaken("P:server", null, ["style"]));
    assert(collectExceptionMsg(imports.previewNotes(manu, "main", folder, "worker")) == "Choose where to put the memories.");

    // With a session: the role first, then the projects, then the worker being made, whom nothing is held for yet.
    auto shown = imports.sessionNotes(manu, "main", repo, "coder");
    assert(shown.folder.get == folder && shown.scope_ == "coder" && shown.scopes.map!(s => s.scope_).array == ["coder", "P:server", "worker"] && shown.rows[0].status == NoteStatus.new_);
    company.db.run("UPDATE positions SET project_id=? WHERE slug='coder'", server);
    shown = imports.sessionNotes(manu, "main", repo, "coder", "worker");
    assert(shown.scopes.map!(s => s.scope_).array == ["P:server", "coder", "worker"] && shown.rows[0].status == NoteStatus.new_);
    assert(imports.sessionNotes(manu, "main", repo, "coder").rows[0].status == NoteStatus.same);
    assert(imports.sessionNotes(manu, "main", buildPath(root, "elsewhere"), "coder").folder.isNull);
    assert(collectExceptionMsg(imports.sessionNotes(manu, "main", repo, "coder", "lead")) == "Choose where to put the memories.");
}

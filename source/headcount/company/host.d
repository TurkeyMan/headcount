/**
 * The host as the rest of the company reaches it: what it says of itself, and asking it to start again.
 *
 * The host is the part of the program that runs sessions' turns and does the work others queue for it.
 * In its own process it is reached through an interface it fills in when it starts. Other processes that
 * open the company, such as the tool server an agent's client starts, know it by a file it keeps fresh in
 * the company's home while it runs, and ask it to start again by leaving a request beside that file.
 */
module headcount.company.host;

import core.time : seconds;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.db : DB, timestamp;
import headcount.company : Company;
import headcount.company.context : CompanyContext;
import headcount.company.types;

/// What a running host says of itself.
struct HostState
{
    long pid;
    string at; /// when it last said so
    bool restartable; /// it was started in a way that can start it again
    string[] worktreeProjects; /// the projects an operator configured a backing repository for
    string serveCompany; /// the company whose server it runs inside, when that is not this one
}

/// How long after a host last said it was running it is taken to have gone.
private enum STALE = 15.seconds;

/// A host running this company's sessions.
interface Host
{
    /// What it is, now.
    HostState state();

    /// Stop gracefully and start again: active sessions resume, idle ones stay idle. Returns once that is underway.
    void restart(StaffId by);

    /// Start reading the usage of every enabled account again, or of the one named.
    void refreshUsage(string account = null);

    /// How many usage readings are still being taken.
    size_t usagePending();
}

/// Whether a process with this ID is running.
bool processRuns(long pid)
{
    if (pid <= 0) return false;
    version (Windows)
    {
        import core.sys.windows.winbase : CloseHandle, GetExitCodeProcess, OpenProcess, STILL_ACTIVE;
        import core.sys.windows.windef : DWORD;

        enum PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        auto handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, cast(DWORD) pid);
        if (handle is null) return false;
        scope (exit) CloseHandle(handle);
        DWORD code;
        return GetExitCodeProcess(handle, &code) != 0 && code == STILL_ACTIVE;
    }
    else
    {
        import core.stdc.errno : EPERM, errno;
        import core.sys.posix.signal : kill;

        return kill(cast(int) pid, 0) == 0 || errno == EPERM;
    }
}

/// The process that hosts the company of a home, by the file it keeps there; 0 when none that still runs does. The company is not opened.
long hostIn(const CompanyContext context)
{
    import std.file : readText;
    import vibe.data.json : parseJsonString;

    if (context is null) return 0;
    try
    {
        const said = parseJsonString(readText(context.hostAlivePath));
        if (said["clean"].type == Json.Type.bool_ && said["clean"].get!bool) return 0;
        const pid = said["pid"].get!long;
        return processRuns(pid) ? pid : 0;
    }
    catch (Exception) return 0;
}

/// Leave a request for the host with this process ID to stop its server: the turns in progress are ended first, and resumed by the next one.
void askToStop(const CompanyContext context, long pid)
{
    leave(context, Json(["pid": Json(pid), "stop": Json(true)]));
}

// Left whole or not at all: the host may read it at any moment.
private void leave(const CompanyContext context, Json asked)
{
    import std.datetime.systime : Clock;
    import std.datetime.timezone : UTC;
    import std.file : rename, write;
    import std.uuid : randomUUID;

    const request = context.hostRestartPath, temporary = request ~ "." ~ randomUUID().toString;
    asked["at"] = timestamp(Clock.currTime(UTC()));
    write(temporary, asked.toString);
    rename(temporary, request);
}

final class HostControl
{
    private Company company;
    private DB db;

    /// The host running in this process; null when none is.
    Host running;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// The host running this company's sessions, in this process or another; none when none has said so lately.
    Nullable!HostState seen()
    {
        import std.datetime.systime : Clock;
        import std.datetime.timezone : UTC;
        import std.file : readText;
        import vibe.data.json : parseJsonString;
        import headcount.db : parseTime;

        if (running !is null) return Nullable!HostState(running.state());
        if (db.context is null) return Nullable!HostState.init;
        try
        {
            const said = parseJsonString(readText(db.context.hostAlivePath));
            const at = parseTime(said["at"].get!string);
            if ((said["clean"].type == Json.Type.bool_ && said["clean"].get!bool) || at.isNull || Clock.currTime(UTC()) - at.get >= STALE) return Nullable!HostState.init;
            HostState state = {pid: said["pid"].get!long, at: said["at"].get!string, restartable: said["restartable"].type == Json.Type.bool_ && said["restartable"].get!bool};
            if (said["worktreeProjects"].type == Json.Type.array)
                foreach (p; said["worktreeProjects"]) state.worktreeProjects ~= p.get!string;
            if (said["serveCompany"].type == Json.Type.string) state.serveCompany = said["serveCompany"].get!string;
            return Nullable!HostState(state);
        }
        catch (Exception) return Nullable!HostState.init;
    }

    /**
     * The host of another process that is running this company's sessions now: one that said so lately and whose
     * process is still there. A host that was killed is not one, however lately it spoke.
     */
    Nullable!HostState elsewhere()
    {
        import std.process : thisProcessID;

        if (running !is null) return Nullable!HostState.init;
        auto state = seen();
        if (state.isNull || state.get.pid == thisProcessID || !processRuns(state.get.pid)) return Nullable!HostState.init;
        return state;
    }

    /// The sessions a restart would cut short, and those already waiting their turn.
    Json restartPlan()
    {
        Json[] interrupted, queued;
        foreach (s; db.all("SELECT x.id,s.handle,x.runtime,x.status FROM sessions x JOIN staff s ON s.id=x.staff_id WHERE x.status IN ('running','queued') ORDER BY x.id"))
            (s["status"] == "running" ? interrupted : queued) ~= s;
        return Json(["interrupted": Json(interrupted), "queued": Json(queued)]);
    }

    /// Say what a restart would do, and unless `dryRun` ask the host for one.
    Json restart(StaffId by, bool dryRun = true)
    {
        auto state = seen();
        if (!dryRun)
        {
            // A company run inside another company's server cannot restart that server; its operators ask for it there.
            if (!state.isNull && state.get.serveCompany == "Serve") fail("Restart Serve from Account settings.");
            if (!state.isNull && state.get.serveCompany.length)
                fail("This company runs inside the " ~ state.get.serveCompany ~ " Serve, which controls restarts. Request the restart from " ~ state.get.serveCompany ~ ".");
            if (state.isNull || !state.get.restartable) fail("No restart-capable host is running. Start harness serve or daemon first.");
            if (running !is null) running.restart(by);
            else leave(db.context, Json(["pid": Json(state.get.pid), "by": Json(by.value)]));
        }
        auto plan = restartPlan();
        plan["dry_run"] = dryRun;
        plan["requested"] = !dryRun;
        if (state.isNull) plan["host"] = null;
        else
        {
            auto host = Json(["pid": Json(state.get.pid), "at": Json(state.get.at), "restartable": Json(state.get.restartable)]);
            if (state.get.worktreeProjects.length)
            {
                Json[] projects;
                foreach (p; state.get.worktreeProjects) projects ~= Json(p);
                host["worktreeProjects"] = Json(projects);
            }
            if (state.get.serveCompany.length) host["serveCompany"] = state.get.serveCompany;
            plan["host"] = host;
        }
        return plan;
    }
}

unittest
{
    import std.exception : collectExceptionMsg;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.db : now;

    static final class Fake : Host
    {
        HostState is_ = HostState(42, "2026-01-01T00:00:00.000Z", true);
        StaffId asked;

        HostState state() => is_;
        void restart(StaffId by) { asked = by; }
        void refreshUsage(string account = null) {}
        size_t usagePending() => 0;
    }

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, manager: "manu")).id;
    company.db.run("INSERT INTO sessions (staff_id,status,runtime,created_at,updated_at) VALUES (?,'running','claude',?,?), (?,'queued','codex',?,?), (?,'idle','claude',?,?)",
        ada, now(), now(), ada, now(), now(), ada, now(), now());

    // With no host, a preview still says what would be interrupted, and a restart has nobody to ask.
    auto preview = company.host.restart(manu);
    assert(preview["dry_run"] == true && preview["requested"] == false && preview["host"].type == Json.Type.null_);
    assert(preview["interrupted"].length == 1 && preview["interrupted"][0]["handle"] == "ada" && preview["queued"].length == 1 && preview["queued"][0]["runtime"] == "codex");
    assert(collectExceptionMsg(company.host.restart(manu, false)) == "No restart-capable host is running. Start harness serve or daemon first.");

    // A host that can be started again is asked; one inside another company's server is not.
    auto fake = new Fake;
    company.host.running = fake;
    auto done = company.host.restart(manu, false);
    assert(done["requested"] == true && done["host"]["pid"] == 42 && done["host"]["restartable"] == true && fake.asked == manu);
    fake.is_.serveCompany = "Acme";
    assert(collectExceptionMsg(company.host.restart(manu, false)) == "This company runs inside the Acme Serve, which controls restarts. Request the restart from Acme.");
    fake.is_.serveCompany = "Serve";
    assert(collectExceptionMsg(company.host.restart(manu, false)) == "Restart Serve from Account settings.");
    assert(company.host.restart(manu)["host"]["serveCompany"] == "Serve");
}

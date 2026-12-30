/**
 * The host: the part of the program that runs a company's sessions and does the work others queue for it.
 *
 * Everything it knows that matters is in the database, so that a host that stops, by request or by crash,
 * loses nothing: the next one puts back in the queue whatever was running and carries on. It works in
 * passes. A pass is cheap when there is nothing to do, and each of its duties fails alone: one that throws is
 * logged and the others still run.
 *
 * It is driven from outside, by a timer in the server or step by step in a test, and holds no thread of its own.
 */
module headcount.host;

import core.time : Duration, hours, minutes, MonoTime, seconds;
import std.algorithm : any, canFind, filter, map;
import std.array : array, join;
import std.conv : to;
import std.datetime.systime : Clock, SysTime;
import std.datetime.timezone : UTC;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString, serializeToJsonString;

import headcount.agent : Account, mergeWake, parseWake, UsageReading, WakeCause;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.homecleanup : HOME_SWEEP_BUDGET, HOME_SWEEP_EVERY, HomeCleanup;
import headcount.company.homes : enclosingCheckout;
import headcount.company.host : Host, HostState;
import headcount.company.types;
import headcount.db : DB, found, now, timestamp;
import headcount.host.delivery : Delivery, Timing;
import headcount.host.dispatch : Dispatch, Room;
import headcount.host.signins : SignIns;
import headcount.host.artifactwork : ArtifactWork;
import headcount.host.forgework : ForgeWork;
import headcount.host.mailbox : Mailbox;
import headcount.host.mirrors : Mirrors;
import headcount.host.archive : ThreadArchiver;
import headcount.host.planuse : PlanUse;
import headcount.host.usage : UsageWatch;
import headcount.host.run : Turns;
import headcount.host.settle : Settle;
public import headcount.host.turn : PAUSE_RESUME, RESTART_RESUME;
import headcount.tools : Caller;
import headcount.tools.mcp : McpServer;

/// How often idle sessions are looked at for ending, and the slow reminders for sending.
private enum IDLE_SWEEP_EVERY = 10.minutes, REMIND_EVERY = 10.minutes;
/// How often a running host says so in the company's home.
private enum SAY_EVERY = 4.seconds;
/// Work on the server's thread that takes this many milliseconds or more is reported.
enum SLOW_MS = 100;

/// How a host is set up.
struct HostOptions
{
    void delegate(string line) log; /// where it says what it did; nowhere when null
    void delegate() restart; /// starts the program again; null when the way it was started cannot
    void delegate() halt; /// stops the program, when another process asks for that; null when it cannot be asked
    string serveCompany; /// the company whose server this host runs inside, when not its own
    string[] worktreeProjects; /// the projects an operator configured a backing repository for
    string mirrorRoot; /// where repository mirrors are kept; in the company's home when empty
    Timing timing; /// how long notices settle and batch
    McpServer tools; /// the tools its agents are served; a host given none runs no turns
    Duration idleSweep = 24.hours; /// how long a temporary worker's session sits without work before it is ended
    Duration nudgeEvery = 1.minutes; /// how often idle workers are looked at for a nudge
    size_t maxConcurrent = 100; /// how many turns run at once: enough that only a small machine need set it
    Room room; /// the room its turns run in, when it shares one with other hosts; `maxConcurrent` is then the room's
    bool delegate() held; /// whether the server it runs inside has paused every company; never, when null
    import headcount.host.clauderetry : ClaudeRetry;
    ClaudeRetry retry;
    SignIns signIns; /// what it shares with the other hosts of its server about the sign-ins they all use; null when it runs alone
    UsageReading delegate(const Account, string[string] env, string cwd) readUsage; /// reads an account's usage; its backend does when null
}

final class HostLoop : Host
{
    private Company company;
    private DB db;
    private HostOptions options;
    private bool started, stopping, restartAsked, wasHeld;
    private SysTime beat, saidAt, homesDue, compressDue, sweepDue, nudgeDue, remindDue;
    private bool compressing;
    private string[string] homeNotes;
    private Delivery delivery;
    private Turns turns;
    private UsageWatch usage;
    private ThreadArchiver archiver;
    private Mirrors mirrors;
    private ForgeWork forge;
    private ArtifactWork artifacts;

    /// Which queued sessions start, and when. Whatever runs turns sets its `launch`.
    Dispatch dispatch;

    this(Company company, HostOptions options = HostOptions.init)
    {
        this.company = company;
        db = company.db;
        this.options = options;
        delivery = new Delivery(company, &log);
        dispatch = new Dispatch(company, &log, &transcript);
        if (options.room !is null) dispatch.room = options.room;
        else dispatch.maxConcurrent = options.maxConcurrent;
        if (options.tools is null) return;
        auto settle = new Settle(company, &log, &transcript);
        turns = new Turns(company, settle, options.tools, &log, &transcript);
        usage = new UsageWatch(company, turns.mail, &log);
        turns.plans = new PlanUse(company, turns.mail, &log);
        archiver = new ThreadArchiver(company, turns.mail, &log);
        if (options.readUsage !is null) usage.read = options.readUsage;
        // A limit that was reached or came near is read again shortly, to learn when it lifts.
        turns.usageMoved = { usage.soon(); };
        settle.limited = (const Account a) { usage.soon(); };
        if (auto signIns = options.signIns)
        {
            // A reading that fails here must not hide a good one another company gave.
            company.accounts.keepSuccessfulUsage = true;
            signIns.join(company, (string account) { usage.refresh(account); });
            usage.elsewhere = (const Account a, bool asked) => signIns.readElsewhere(company, a, asked);
            settle.limited = (const Account a) {
                usage.soon();
                signIns.limited(company, a);
            };
        }
        // A company with no home on disk has nowhere to keep a mirror, and so no forge work.
        if (company.context.home.length)
        {
            mirrors = new Mirrors(company, turns.mail, &log, options.mirrorRoot);
            company.homeCleanup.releasing = &mirrors.releaseHome;
            turns.mirrorsFor = &mirrors.mirrorsFor;
            forge = new ForgeWork(company, turns.mail, &log);
            forge.merged = &mirrors.advance;
            artifacts = new ArtifactWork(company, turns.mail, &log);
        }
        turns.retry = dispatch.retry = options.retry;
        turns.ended = (SessionId id) {
            if (options.retry !is null) options.retry.finish(company, id, false);
            dispatch.ended(id);
        };
        turns.addressed = &delivery.addressed;
        turns.startFailure = &delivery.reportStartFailure;
        dispatch.launch = &turns.launch;
        delivery.steer = &turns.steer;
    }

    /**
     * Where turns in progress leave what they need of the host; null for a host that runs none. Whoever drives the
     * host waits on it between passes and calls `attend` when something arrives, so that an agent's tool call is
     * answered at once and not at the next pass.
     */
    Mailbox mail() => turns is null ? null : turns.mail;

    /// Do what turns in progress have asked for.
    void attend()
    {
        const work = Work.begin;
        if (turns !is null) turns.mail.drain();
        slow("what turns asked", work);
    }

    private void log(string line)
    {
        // What it says is for people to read: a log that fails must never leave a session half dealt with.
        try
        {
            if (options.log !is null) options.log(line);
        }
        catch (Exception) {}
    }

    // ── what the company sees of it ──

    HostState state()
    {
        import std.process : thisProcessID;

        return HostState(thisProcessID, timestamp(beat), options.restart !is null, options.worktreeProjects, options.serveCompany);
    }

    /// Asked for from a tool or the web; the next pass acts on it, outside whatever transaction asked.
    void restart(StaffId by)
    {
        restartAsked = true;
        log("[host] restart requested by @" ~ company.org.staff(by).handle);
    }

    void refreshUsage(string account = null)
    {
        if (usage !is null) usage.refresh(account, true);
    }

    size_t usagePending() => usage is null ? 0 : usage.pending;

    // ── starting and stopping ──

    /// Take over the company's sessions: put back what a previous host left in the middle, then stand as its host.
    void start()
    {
        if (started) throw new Exception("Host already started");
        stopping = false;
        // Two hosts on one company would each take the other's turns for ones cut short, and run them again.
        auto other = company.host.elsewhere();
        if (!other.isNull)
            throw new CannotServe(CannotServe.Because.companyRunning, "Another host is running this company (process " ~ other.get.pid.to!string ~ ", last heard " ~ other.get.at ~ "). Stop it first.");
        registerSignIns();
        warnHomesInCheckout();
        sweepHomes(Clock.currTime(UTC()), true);
        log("[host] previous exit: " ~ (leftClean() ? "clean" : "unclean or first start"));
        recover();
        if (turns !is null) turns.plans.recover();
        beat = Clock.currTime(UTC());
        say(false);
        company.host.running = this;
        started = true;
    }

    // ── what other processes see of it ──

    // Whether the last host here said it had stood down with nothing left in the middle.
    private bool leftClean()
    {
        import std.file : readText;

        if (db.context is null) return false;
        try
        {
            const clean = parseJsonString(readText(db.context.hostAlivePath))["clean"];
            return clean.type == Json.Type.bool_ && clean.get!bool;
        }
        catch (Exception) return false;
    }

    // Say in the company's home that a host is running it, or that it stood down cleanly.
    private void say(bool clean)
    {
        import std.file : mkdirRecurse, write;
        import std.process : thisProcessID;

        if (db.context is null) return;
        saidAt = beat;
        auto said = Json(["pid": Json(thisProcessID), "at": Json(timestamp(beat)), "running": Json(turns is null ? 0 : cast(long) turns.busy), "clean": Json(clean),
            "restartable": Json(options.restart !is null)]);
        if (options.worktreeProjects.length) said["worktreeProjects"] = Json(options.worktreeProjects.map!(p => Json(p)).array);
        if (options.serveCompany.length) said["serveCompany"] = Json(options.serveCompany);
        mkdirRecurse(db.context.home);
        write(db.context.hostAlivePath, said.toString);
    }

    // What another process asked this one to do: start again, or stop.
    private enum Asked { nothing, restart, stop }

    // A request left by another process. One left for an earlier host is thrown away.
    private Asked requestLeft()
    {
        import std.file : exists, readText, remove;
        import std.process : thisProcessID;

        if (db.context is null || !db.context.hostRestartPath.exists) return Asked.nothing;
        Json asked;
        try asked = parseJsonString(readText(db.context.hostRestartPath));
        catch (Exception) return Asked.nothing; // being written, or not a request at all
        remove(db.context.hostRestartPath);
        if (asked["pid"].type != Json.Type.int_ || asked["pid"].get!long != thisProcessID) return Asked.nothing;
        if (asked["stop"].type == Json.Type.bool_ && asked["stop"].get!bool)
        {
            log("[host] another process asked for a stop");
            return Asked.stop;
        }
        string who = "another process";
        try who = "@" ~ company.org.staff(StaffId(asked["by"].get!long)).handle;
        catch (Exception) {}
        log("[host] restart requested by " ~ who);
        return Asked.restart;
    }

    /**
     * Begin to stand several hosts of one server down: their agents are asked to pause, nothing new starts, and
     * they have until `grace` is over to end their turns. `stop` then stops those that have not.
     */
    static void quiet(HostLoop[] hosts, Duration grace)
    {
        import core.thread : Thread;
        import core.time : msecs;

        foreach (host; hosts)
        {
            host.stopping = true;
            if (host.turns !is null) host.turns.quiet();
        }
        const until = MonoTime.currTime + grace;
        // What the turns ask for meanwhile is still done, for all the hosts alike.
        while (hosts.any!(h => h.turns !is null && h.turns.busy) && MonoTime.currTime < until)
        {
            foreach (host; hosts)
                if (host.turns !is null) host.turns.mail.drain();
            Thread.sleep(20.msecs);
        }
    }

    /**
     * Stand down. Turns in progress are told to stop and given a while to say how they ended. Sessions still
     * running after that are left as they are for the next host to put back.
     */
    void stop(Duration patience = 30.seconds)
    {
        import core.time : MonoTime;

        stopping = true;
        started = false;
        if (turns !is null)
        {
            turns.stop();
            if (mirrors !is null)
            {
                mirrors.stop();
                forge.stop();
                artifacts.stop();
                company.homeCleanup.releasing = null;
            }
            const until = MonoTime.currTime + patience;
            while ((turns.busy || (mirrors !is null && (mirrors.busy || forge.busy))) && MonoTime.currTime < until)
            {
                turns.mail.wait(1.seconds);
                turns.mail.drain();
            }
            if (turns.busy) log("[host] " ~ turns.busy.to!string ~ " turn(s) had not stopped when the host stood down");
            turns.mail.close();
        }
        if (options.signIns !is null) options.signIns.leave(company);
        if (company.host.running is this) company.host.running = null;
        // It left cleanly only if nothing is still marked as running and all that was written is in the database itself.
        try
        {
            if (db.get("SELECT COUNT(*) n FROM sessions WHERE status='running'")["n"].get!long) log("[host] sessions were still running: the next start will put them back");
            else
            {
                db.run("PRAGMA wal_checkpoint(TRUNCATE)");
                beat = Clock.currTime(UTC());
                say(true);
            }
        }
        catch (Exception e) log("[host] could not mark a clean exit: " ~ e.msg);
    }

    /**
     * Whatever ran under the last host is gone with it. A turn someone had asked to stop stays stopped. Any
     * other is queued again, told why, with the prompt it was working on and anything that arrived since.
     * Notices a turn had claimed and not finished with are offered again.
     */
    private void recover()
    {
        db.tx({
            foreach (s; db.list!Session("SELECT * FROM sessions WHERE status='running'"))
            {
                if (!s.interrupt_by.isNull && !s.end_requested)
                {
                    // A crash between the request and its outcome must not bring the stopped turn back.
                    db.run("UPDATE sessions SET status='idle', active_prompt=NULL, pause_now=0, interrupt_by=NULL, error=NULL, first_prompt_state=2, turns=turns+1, updated_at=? WHERE id=?",
                        now(), s.id);
                    continue;
                }
                string text;
                long[] chats;
                WakeCause[] wake;
                try
                {
                    if (s.active_prompt.get("").length)
                    {
                        const active = parseJsonString(s.active_prompt.get);
                        if (active["text"].type == Json.Type.string) text = active["text"].get!string;
                        if (active["convs"].type == Json.Type.array)
                            foreach (c; active["convs"]) chats ~= c.to!long;
                        if (active["wake"].type == Json.Type.array) wake = parseWake(active["wake"].toString);
                    }
                    foreach (c; parseJsonString(s.prompt_convs.length ? s.prompt_convs : "[]"))
                        if (!chats.canFind(c.to!long)) chats ~= c.to!long;
                }
                catch (Exception) {}
                const prompt = [s.pause_now ? PAUSE_RESUME : RESTART_RESUME, text, s.prompt.get("")].filter!(p => p.length).join("\n\n");
                // The causes of the turn that was cut short stay, with why it runs again.
                const causes = mergeWake([s.pause_now ? WakeCause.pauseResume : WakeCause.restartResume], wake, s.prompt.get("").length ? parseWake(s.prompt_wake) : null);
                db.run("UPDATE sessions SET status='queued', prompt=?, prompt_convs=?, prompt_wake=?, active_prompt=NULL, pause_now=0, interrupt_by=NULL, updated_at=? WHERE id=?",
                    prompt, serializeToJsonString(chats), causes, now(), s.id);
            }
            db.run("UPDATE notices SET claimed_session=NULL WHERE claimed_session IS NOT NULL");
        });
    }

    /**
     * Homes inside a Git checkout let git and npm, run in a home, act on that checkout. Said, not refused: the
     * homes sit there until an operator moves the data, and refusing would stop every session. Sessions are
     * fenced meanwhile.
     */
    private void warnHomesInCheckout()
    {
        import std.process : thisProcessID;

        if (db.context is null) return;
        try
        {
            const homes = db.context.homesDir, checkout = enclosingCheckout(homes);
            if (!checkout.length) return;
            const summary = "Session homes (" ~ homes ~ ") are inside the Git checkout " ~ checkout ~ ". Workers are fenced (git ceiling, stub package.json), "
                ~ "but the homes should move outside any checkout: set HARNESS_HOME to a folder outside it (T-303).";
            log("[host] WARNING: " ~ summary);
            company.events.emit(Emit(type: "host.homes_in_checkout", entity: company.refer(Entity.host, thisProcessID), summary: summary,
                payload: Json(["homes": Json(homes), "checkout": Json(checkout)])));
        }
        catch (Exception e) log("[host] homes location check failed: " ~ e.msg);
    }

    // ── a pass ──

    // A line in a session's own log, which people read beside its transcript.
    private void transcript(SessionId session, string line)
    {
        import std.file : append, mkdirRecurse;
        import std.path : buildPath;

        if (db.context is null) return;
        try
        {
            mkdirRecurse(db.context.logsDir);
            append(buildPath(db.context.logsDir, "S-" ~ session.to!string ~ ".log"), "[" ~ now() ~ "] " ~ line ~ "\n");
        }
        catch (Exception) {}
    }

    // One duty of a pass, which may fail without stopping the others.
    private void duty(string what, scope void delegate() perform)
    {
        const work = Work.begin;
        try perform();
        catch (Exception e) log("[host] " ~ what ~ " failed: " ~ e.msg);
        slow(what, work);
    }

    import headcount.busy : Work;

    // The host works on the thread that answers requests: what keeps it long is said, so that it can be found.
    private void slow(string what, const Work work)
    {
        import headcount.busy : note;

        const took = note(what, work).total!"msecs";
        if (took >= SLOW_MS) log("[slow] " ~ what ~ " took " ~ took.to!string ~ " ms");
    }

    /// One pass over everything the host looks after.
    void tick(SysTime at = Clock.currTime(UTC()))
    {
        if (stopping || !started) return;
        const left = requestLeft();
        if (left == Asked.stop && options.halt !is null)
        {
            options.halt();
            return;
        }
        if (left == Asked.restart) restartAsked = true;
        if (restartAsked)
        {
            restartAsked = false;
            if (options.restart !is null)
            {
                options.restart();
                return;
            }
        }
        // The heartbeat, by which people are told whether anything is running the agents at all.
        beat = at;
        if (at - saidAt > SAY_EVERY) duty("heartbeat", { say(false); });
        if (turns !is null)
        {
            duty("turns", { turns.mail.drain(); });
            // Before notices are delivered, and also while all agents are paused.
            // A pause of every company is said to the agents of each.
            const held = options.held !is null && options.held();
            if (held && !wasHeld) db.run("UPDATE sessions SET pause_now=? WHERE status='running' AND pause_now=0", cast(long) PauseAsk.ask);
            if (!held && wasHeld) company.sessions.pauseOver();
            wasHeld = held;
            duty("turn stops", { turns.watch(); });
        }
        // A pause is in effect once nothing that passed its check is still on its way to a session.
        duty("pause confirmation", {
            auto hold = company.sessions.hold();
            if (!hold.isNull && hold.get.confirmed_at.isNull && company.sessions.confirmHold()) log("[host] global pause in effect");
        });
        // Before this pass delivers what they pass on.
        duty("live handover completion", {
            foreach (line; company.handovers.completeLive()) log("[host] " ~ line);
        });
        // Before anything starts on an account another company found to be limited.
        if (options.signIns !is null) duty("shared sign-ins", { options.signIns.pass(); });
        // While all agents are paused, nothing is given to them and nothing new starts: it all waits.
        const paused = !company.sessions.hold().isNull || (options.held !is null && options.held());
        if (!paused) duty("notice delivery", { delivery.pass(at, options.timing); });
        duty("dispatch", {
            if (!paused) dispatch.pass(at);
        });
        duty("home sweep", { sweepHomes(at); });
        // Nothing acts on agents that are idle only because all are paused.
        if (!paused) duty("idle sweep", { sweepIdle(at); });
        duty("record compression", { compressRecords(at); });
        if (!paused) duty("nudges", {
            if (at < nudgeDue) return;
            nudgeDue = at + options.nudgeEvery;
            foreach (line; company.presence.nudge()) log(line);
        });
        if (usage !is null) duty("usage check", { usage.pass(at); });
        if (archiver !is null) duty("thread archive", { archiver.pass(); });
        duty("cross-company chats", {
            if (options.tools !is null)
                company.peerChats.serveRequests((StaffId staff, SessionId session, string tool, Json args) {
                    auto caller = Caller(company, staff, session);
                    return options.tools.text(caller, tool, args);
                });
            company.peerChats.drain();
        });
        if (mirrors !is null) duty("mirrors", { mirrors.pass(); });
        if (forge !is null) duty("forge writes", { forge.pass(); });
        // Apart from the forge's cycle, and each kind in slots of its own: a long fetch keeps nothing else waiting.
        if (artifacts !is null) duty("forge artifact work", { artifacts.pass(); });
        duty("reminders", {
            if (at < remindDue) return;
            company.presence.remind(at);
            remindDue = at + REMIND_EVERY;
        });
    }

    // Temporary workers and reviewers whose sessions have sat without work are ended.
    private void sweepIdle(SysTime at)
    {
        import headcount.company.presence : SWEEP_SUMMARY;

        if (at < sweepDue) return;
        sweepDue = at + IDLE_SWEEP_EVERY;
        const hours = (options.idleSweep.total!"minutes" + 30) / 60;
        foreach (s; company.sessions.sweepable(options.idleSweep, at))
        {
            if (turns !is null && turns.running(s.id)) continue;
            const name = "S-" ~ s.id.to!string;
            // Ended only if nothing touched it since it was found. A retired worker's last session is held so that a
            // revival can carry on in it: the home sweep removes its home once the hold is over.
            const home = db.tx({
                const current = company.sessions.get(s.id);
                if (current.status != s.status || current.updated_at != s.updated_at) return null;
                company.sessions.close(s.id, SWEEP_SUMMARY ~ " " ~ hours.to!string ~ "h without work" ~ (s.summary.get("").length ? ". Last summary: " ~ s.summary.get : ""));
                return company.workers.held(company.sessions.get(s.id)) ? null : current.home_dir.get(null);
            });
            if (home.length)
            {
                try
                {
                    auto gone = company.homeCleanup.tearDown(home);
                    if (!gone.removed && gone.kept.length) note(home, "[host] kept " ~ home ~ ": " ~ gone.kept);
                }
                catch (Exception e) note(home, "[host] could not remove " ~ home ~ ": " ~ e.msg ~ ". Retrying on a later sweep.");
            }
            transcript(s.id, "SWEPT idle for over " ~ hours.to!string ~ "h");
            log("[" ~ name ~ "] ended by the idle sweep (" ~ hours.to!string ~ "h without work)");
        }
    }

    // ── ended homes ──

    // Every installation starts with this machine's own sign-ins as accounts: without one no agent could run.
    private void registerSignIns()
    {
        import headcount.agent : agentBackends;

        company.accounts.registerMachineSignIns();
        foreach (b; agentBackends)
        {
            if (b.hostDefault || options.tools is null || db.get("SELECT 1 FROM accounts WHERE provider=? AND kind='default'", b.id).found || !b.installed) continue;
            const added = company.accounts.registerMachineSignIn(b);
            if (added.length) log("[host] registered this machine's " ~ b.label ~ " sign-in as account " ~ added);
        }
        // Never a silent substitute for the account the host was told to use.
        const warning = company.accounts.fallbackWarning;
        if (warning.length) log("[host] WARNING: " ~ warning);
    }

    // Each home's state is said once for each change, not on every sweep.
    private void note(string key, string line)
    {
        if (homeNotes.get(key, null) == line) return;
        homeNotes[key] = line;
        log(line);
    }

    // Ended homes are found from the homes folders themselves: nothing about them is held only in memory.
    private void sweepHomes(SysTime at, bool force = false)
    {
        if (!force && at < homesDue) return;
        homesDue = at + HOME_SWEEP_EVERY;
        HomeCleanup.Swept swept;
        try swept = company.homeCleanup.sweep(at, budget: HOME_SWEEP_BUDGET);
        catch (Exception e)
        {
            log("[host] home sweep failed: " ~ e.msg);
            return;
        }
        if (swept.more) homesDue = at; // the next pass carries on
        foreach (home; swept.removed) homeNotes.remove(home);
        if (swept.removed.length) log("[host] removed " ~ swept.removed.length.to!string ~ " ended session home(s)");
        foreach (k; swept.kept) note(k[0], "[host] kept " ~ k[0] ~ ": " ~ k[1]);
        foreach (f; swept.failed) note(f[0], "[host] could not remove " ~ f[0] ~ ": " ~ f[1] ~ ". Retrying on a later sweep.");
        // A prune that failed stays on record and every sweep tries it again.
        foreach (f; swept.pruneFailed)
        {
            import std.string : indexOf;

            const cut = f.indexOf(": ");
            note("prune:" ~ (cut < 0 ? f : f[0 .. cut]), "[host] git worktree prune failed for " ~ f ~ ". Retrying on a later sweep.");
        }
    }

    // ── records ──

    // A record nobody has touched for some hours is compressed, an hour apart at most, on a thread of its own.
    private void compressRecords(SysTime at)
    {
        import std.format : format;
        import headcount.background : background;

        if (at < compressDue || compressing || db.context is null) return;
        compressDue = at + 1.hours;
        auto records = company.records;
        auto due = records.dormant.filter!(id => !db.get("SELECT 1 FROM sessions WHERE id=? AND status='running'", id).found).array;
        if (!due.length) return;
        auto done = mail;
        void compressAll()
        {
            string[] said;
            size_t count;
            ulong before, after;
            foreach (id; due)
            {
                try
                {
                    ulong was, became;
                    if (!records.compressRecord(id, was, became)) continue;
                    ++count;
                    before += was;
                    after += became;
                }
                catch (Exception e) said ~= "[S-" ~ id.to!string ~ "] could not compress its record: " ~ e.msg;
            }
            if (count) said ~= format("[host] compressed %s dormant session record(s): %.1f MB → %.1f MB", count, before / 1e6, after / 1e6);
            void tell()
            {
                compressing = false;
                foreach (line; said) log(line);
            }
            if (done is null) tell();
            else done.send(&tell);
        }

        compressing = true;
        if (done is null) compressAll();
        else background(&compressAll);
    }
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir;
    import std.path : buildPath;

    import headcount.company : testCompany;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire;

    const root = buildPath(tempDir, "headcount-host-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    auto company = testCompany();
    scope (exit) company.close();
    company.db.context = new CompanyContext(root, "main");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, manager: "manu")).id;
    const bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent, manager: "manu")).id;

    // A turn that was running when the last host went: one mid-work, one a person had asked to stop.
    const working = company.db.insert("INSERT INTO sessions (staff_id,status,prompt,prompt_convs,prompt_wake,active_prompt,created_at,updated_at) VALUES (?,'running',?,?,?,?,?,?)",
        ada, "A later message.", "[7]", `["notice"]`, `{"text":"Count the rows.","convs":[3,7],"wake":["review"]}`, now(), now());
    const stopped = company.db.insert("INSERT INTO sessions (staff_id,status,interrupt_by,active_prompt,turns,created_at,updated_at) VALUES (?,'running',?,?,4,?,?)",
        bob, manu, `{"text":"Do not finish this.","convs":[]}`, now(), now());

    string[] said;
    bool again, halted;
    auto host = new HostLoop(company, HostOptions(log: (line) { said ~= line; }, restart: { again = true; }, halt: { halted = true; }));
    assert(company.host.running is null);
    host.start();
    assert(company.host.running is host && collectExceptionMsg(host.start()) == "Host already started");
    // An agent of a new company has an account to run on.
    assert(company.accounts.fallback.get.name == "claude" && company.accounts.all.map!(a => a.name).canFind("codex"));

    auto queued = company.db.get("SELECT status, prompt, prompt_convs, prompt_wake, active_prompt FROM sessions WHERE id=?", working);
    assert(queued["status"] == "queued" && queued["prompt"] == RESTART_RESUME ~ "\n\nCount the rows.\n\nA later message." && queued["prompt_convs"] == "[3,7]");
    assert(queued["prompt_wake"].get!string.canFind("restart_resume") && queued["prompt_wake"].get!string.canFind("review") && queued["prompt_wake"].get!string.canFind("notice"));
    assert(queued["active_prompt"].type == Json.Type.null_);
    auto idle = company.db.get("SELECT status, turns, interrupt_by, active_prompt FROM sessions WHERE id=?", stopped);
    assert(idle["status"] == "idle" && idle["turns"] == 5 && idle["interrupt_by"].type == Json.Type.null_ && idle["active_prompt"].type == Json.Type.null_);

    // The company sees a host it can ask to start again, and the next pass does so.
    assert(company.host.restart(manu, false)["requested"] == true && !again);
    host.tick();
    assert(again && said.canFind("[host] restart requested by @manu"));

    // Another process that opens the company knows the host by the file it keeps, and asks it to start again by leaving a request.
    import std.file : readText;

    const alive = parseJsonString(readText(company.db.context.hostAlivePath));
    assert(alive["clean"] == false && alive["restartable"] == true && said.canFind("[host] previous exit: unclean or first start"));
    company.host.running = null;
    again = false;
    assert(company.host.seen.get.restartable && company.host.restart(manu, false)["requested"] == true && exists(company.db.context.hostRestartPath) && !again);
    company.host.running = host;
    host.tick();
    assert(again && !exists(company.db.context.hostRestartPath) && !halted);

    // It is asked to stop in the same way, by whoever knows only the company's home.
    import headcount.company.host : askToStop, hostIn;

    again = false;
    assert(hostIn(company.db.context) == parseJsonString(readText(company.db.context.hostAlivePath))["pid"].get!long && !hostIn(null));
    askToStop(company.db.context, hostIn(company.db.context));
    host.tick();
    assert(halted && !again && !exists(company.db.context.hostRestartPath));

    // A temporary worker whose session has sat a day without work is ended, and leaves with it.
    import headcount.company : testPosition;
    import headcount.company.presence : SWEEP_SUMMARY;

    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const cy = company.org.hire(Hire(handle: "cy", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const stale = SessionId(company.db.insert("INSERT INTO sessions (staff_id,status,summary,turns,created_at,updated_at) VALUES (?,'idle','Parsed it.',3,?,?)", cy, now(),
        (Clock.currTime(UTC()) - 25.hours).timestamp));
    company.db.run("UPDATE notices SET delivered_at=? WHERE staff_id=?", now(), cy);
    host.tick();
    const swept = company.sessions.get(stale);
    assert(swept.status == SessionStatus.done && swept.summary.get == SWEEP_SUMMARY ~ " 24h without work. Last summary: Parsed it." && company.org.staff(cy).status == StaffStatus.retired
        && said.canFind("[S-" ~ stale.to!string ~ "] ended by the idle sweep (24h without work)"));

    // A pause is confirmed by the pass that finds nothing on its way.
    company.sessions.holdAll(manu, true);
    host.tick();
    assert(said.canFind("[host] global pause in effect") && !company.sessions.hold().get.confirmed_at.isNull);

    // Once stood down it answers for nothing.
    company.db.run("UPDATE sessions SET status='idle' WHERE status='running'");
    host.stop();
    assert(company.host.running is null && collectExceptionMsg(company.host.restart(manu, false)) == "No restart-capable host is running. Start harness serve or daemon first.");
    // It said it left cleanly, and the next one reads that.
    assert(parseJsonString(readText(company.db.context.hostAlivePath))["clean"] == true && company.host.seen.isNull);
    auto next = new HostLoop(company, HostOptions(log: (line) { said ~= line; }));
    next.start();
    assert(said.canFind("[host] previous exit: clean"));
    next.stop();

    // A company another process is hosting is left to it; once that process has gone, however it went, the company can be taken up.
    import std.algorithm : startsWith;
    import std.file : write;
    import std.process : kill, spawnProcess, wait, Config, thisProcessID;
    import headcount.company.host : processRuns;
    import headcount.db : timestamp;

    version (Windows) auto other = spawnProcess(["ping", "-n", "60", "127.0.0.1"], null, Config.suppressConsole);
    else auto other = spawnProcess(["sleep", "60"]);
    write(company.db.context.hostAlivePath, Json(["pid": Json(other.processID), "at": Json(timestamp(Clock.currTime(UTC()))), "clean": Json(false)]).toString);
    assert(processRuns(other.processID) && processRuns(thisProcessID) && company.host.elsewhere().get.pid == other.processID);
    auto second = new HostLoop(company, HostOptions(log: (line) { said ~= line; }));
    assert(collectExceptionMsg(second.start()).startsWith("Another host is running this company (process " ~ other.processID.to!string ~ ", last heard "));
    kill(other);
    wait(other);
    assert(!processRuns(other.processID) && company.host.elsewhere().isNull);
    second.start();
    second.stop();
}

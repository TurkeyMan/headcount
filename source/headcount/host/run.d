/**
 * Running turns.
 *
 * A turn is claimed, run in its backend and settled. The claiming and the settling are the host's, on its
 * own thread, with the company's database. The running is the backend's, on a thread of its own, which may
 * take hours and knows nothing of the company: what it needs it asks through the mailbox, and when it is
 * done it leaves its result there.
 *
 * So a turn in progress is, to the host, an entry in a table: something that can be handed a message or told
 * to stop, and that will say when it has ended.
 */
module headcount.host.run;

import core.thread : Thread;
import std.algorithm : any, canFind, count, filter, map, startsWith;
import std.array : array, join;
import std.conv : to;
import std.string : strip;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString, serializeToJsonString;

import headcount.agent.record : Turnlet;
import headcount.background : background;
import headcount.agent : Account, AccountKind, AgentBackend, agentBackend, LiveTurn, ModelChange, nativeProfile, NetworkAccess, Sending, WakeCause, profileDir, TurnResult, TurnSink, TurnSpec, Unanswered;
import core.time : Duration, MonoTime, seconds;
import headcount.company : Company;
import headcount.company.events : BROADCAST_TYPE, Emit, PendingNotice;
import headcount.company.sessions : switchState;
import headcount.company.startup : StartupGuidanceError;
import headcount.company.types;
import headcount.agent.sandbox : ownFolder, ownProfile, Sight;
import headcount.company.workdirs : Workspace;
import headcount.db : DB, found, now;
import headcount.host.claim : Claim, claim;
import headcount.host.mailbox : Mailbox;
import headcount.host.planuse : PlanUse;
import headcount.host.settle : Settle, Stopped;
import headcount.host.turn : isTransientError, Outcome, PAUSE_ASK;
import headcount.tools : Caller;
import headcount.tools.mcp : McpServer;

/// What an agent whose unread announcements wait is told with its turn.
private enum ANNOUNCEMENTS = "[There are unread announcements in your Inbox. Use inbox(broadcasts_only=true, mark_read=true) to read them. "
    ~ "No acknowledgement or reply is expected.]";

version (Windows)
{
    pragma(lib, "advapi32");
    // The system's own generator, as advapi32 exports it.
    private extern (Windows) ubyte SystemFunction036(void* buffer, uint length) nothrow @nogc;
}

/// A value nobody can guess, as hex.
// The session whose record a tool call asks to read, or 0.
private long recordAsked(Json message)
{
    import headcount.company.types : parseId;
    import headcount.tools.kits : unfolded;

    try
    {
        if (message["method"].opt!string != "tools/call") return 0;
        auto args = message["params"]["arguments"];
        if (unfolded(message["params"]["name"].opt!string, args) != "record_read") return 0;
        const session = args["session"];
        return session.type == Json.Type.int_ ? session.get!long : parseId(session.get!string);
    }
    catch (Exception) return 0; // the tool says what is wrong with it
}

unittest
{
    import vibe.data.json : parseJsonString;

    long asked(string text) => recordAsked(parseJsonString(text));
    assert(asked(`{"method":"tools/call","params":{"name":"record_read","arguments":{"session":"S-12"}}}`) == 12);
    assert(asked(`{"method":"tools/call","params":{"name":"record_read","arguments":{"session":12}}}`) == 12);
    assert(asked(`{"method":"tools/call","params":{"name":"session","arguments":{"action":"record_read","args":{"session":"S-12"}}}}`) == 12);
    assert(!asked(`{"method":"tools/call","params":{"name":"session","arguments":{"action":"list","args":{"session":"S-12"}}}}`));
    assert(!asked(`{"method":"tools/call","params":{"name":"record_read","arguments":{"session":"?"}}}`));
    assert(!asked(`{"method":"tools/call","params":{"name":"record_read"}}`) && !asked(`{"method":"tools/call","params":{"name":"inbox"}}`) && !asked(`{"method":"ping"}`));
}

private string secret(size_t bytes)
{
    import std.digest : toHexString, LetterCase;

    auto raw = new ubyte[bytes];
    version (Windows)
    {
        if (!SystemFunction036(raw.ptr, cast(uint) raw.length)) throw new Exception("The system gave no random bytes");
    }
    else
    {
        import std.stdio : File;

        if (File("/dev/urandom", "rb").rawRead(raw).length != bytes) throw new Exception("The system gave no random bytes");
    }
    return toHexString!(LetterCase.lower)(raw).idup;
}

final class Turns
{
    private Company company;
    private DB db;
    private Settle settle;
    private McpServer tools;
    private void delegate(string) log;
    private void delegate(SessionId, string) note;

    private static final class Live
    {
        LiveTurn turn;
        StaffId staff;
        Claim claim;
        ConversationId[] chats; // those the turn is charged with so far
        bool forPause; // the host stopped it for a pause
        bool asked; // its agent was asked to pause
        bool mayStop; // the turn is to be stopped if it does not end by then
        MonoTime pauseBy;
        string interruptedBy; // the handle of whoever asked for it to be stopped
        bool carried; // no backend ever saw its prompt, which is already among the unanswered
        string workdirs, network; // what the turn tells the agent of its folders and its network, when either changed
        size_t seeded; // the items of history its new session of the backend is first given
        string seedKind;
        string lost; // a session of the backend that had to be built again from the record
        size_t recalled;
        // What was given to the backend and it has not yet said it took in, by receipt; the prompt's is 0.
        Awaited[long] awaited;
        long receipts;
        bool promptReceived; // the backend said it took the prompt in
        MonoTime followDue; // when its transcript is next looked at
        ulong followed; // the size the transcript had when it was last taken into the record
        bool following; // it is being taken now, on another thread
        string movedTo; // the model its client put in the place of the one it was started with
        bool[string] moves; // the changes of model for this turn alone that were told
        long cluster; // the turns whose use of a plan is measured together with its own; 0 for none
    }

    // A text on its way to a backend: the notices it carries, and what the record held when it went.
    private static struct Awaited
    {
        NoticeId[] notices;
        Sending sent;
    }

    /// How often a running turn's transcript is looked at for more to take into the record.
    enum FOLLOW_EVERY = 4.seconds;

    // Where each backend session's client writes it, once the client has said.
    private string[string] transcripts;
    private bool[string] brought; // what has been looked for in a session's other profile, by session, native session and profile

    private Live[SessionId] live;
    private string[SessionId] effortSaid;
    private bool stopping, aborting;

    /// How long an agent asked to pause has to end its turn before the turn is stopped.
    Duration pausePatience = 30.seconds;

    /// Where turns reach the host. Whoever drives the host empties it.
    Mailbox mail;

    /// Told when a session's turn is over, however it ended.
    void delegate(SessionId session) ended;
    /// Lets a confined session see the repositories its worktrees work in.
    void delegate(const Session, ref Sight) showsMirrors;
    /// Whether a notice is aimed at the agent; for the record of why a turn runs.
    bool delegate(StaffId staff, const PendingNotice notice) addressed;
    /// Told why an agent's session could not start.
    void delegate(StaffId staff, string reason) startFailure;
    /// Measures what turns draw from their sign-in's plan; null to measure nothing.
    PlanUse plans;
    /// Told when a backend saw an account's usage move near a limit.
    void delegate() usageMoved;
    /// Makes a session's turn. The session's backend makes it unless something else is put here.
    LiveTurn delegate(const Session session, TurnSpec spec, TurnSink sink) make;

    this(Company company, Settle settle, McpServer tools, void delegate(string) log, void delegate(SessionId, string) note)
    {
        this.company = company;
        db = company.db;
        this.settle = settle;
        this.tools = tools;
        this.log = log;
        this.note = note;
        mail = new Mailbox;
        make = (const Session s, TurnSpec spec, TurnSink sink) {
            const name = s.runtime.get("claude");
            auto backend = agentBackend(name);
            if (backend is null) throw new Exception("No agent backend is called " ~ name);
            return backend.turn(spec, sink);
        };
        tools.record = (ref Caller c, string line) { if (c.session) note(c.session, line); };
        tools.crashed = (ref Caller c, string tool, Throwable error) {
            log("[S-" ~ c.session.to!string ~ "] tool " ~ tool ~ " crashed" ~ (tool == "broadcast_notice" ? "" : ": " ~ error.toString));
        };
    }

    /// How many turns are in progress.
    size_t busy() const => live.length;

    /// Whether a session's turn is in progress here.
    bool running(SessionId id) const => (id in live) !is null;

    /// The network a session gets on its next turn: what its agent's settings ask for, as far as its backend and the operator allow.
    NetworkAccess network(const Session s, const Staff me)
    {
        import headcount.company.roles : accessOf;

        const known = agentBackend(s.runtime.get("claude"));
        const backend = known is null ? agentBackend("claude") : known;
        return backend.network(accessOf(me, company.startup.roleOf(s, me)));
    }

    // The environment a turn's processes get: its account's, and nothing of a Git checkout its home may lie in.
    private string[string] environmentFor(string home, const Nullable!Account account)
    {
        import headcount.agent : noRuntimeReason;
        import headcount.company.homes : gitCeiling;

        if (!account.isNull)
            if (auto why = noRuntimeReason(account.get)) throw new Exception(`account "` ~ account.get.name ~ `" cannot run agent sessions: ` ~ why);
        auto env = company.accounts.environment(account);
        env["GIT_CEILING_DIRECTORIES"] = gitCeiling(home, env.get("GIT_CEILING_DIRECTORIES", null));
        return env;
    }

    // A session that cannot start for want of guidance keeps its input and says why once.
    private void blockOnGuidance(SessionId id, const Staff me, string reason)
    {
        const error = "Cannot start: " ~ reason;
        if (company.sessions.get(id).error.get("") == error) return;
        const name = "S-" ~ id.to!string;
        db.tx({
            db.run("UPDATE sessions SET error=?, updated_at=? WHERE id=?", error, now(), id);
            company.events.emit(Emit(type: "session.guidance_blocked", entity: company.refer(id), actor: me.id,
                notify: company.org.managersOf(me).map!(m => m.id).array,
                summary: name ~ " (@" ~ me.handle ~ ") cannot start: " ~ reason ~ ". Its queued input is kept; it starts once the guidance is corrected."));
        });
        log("[" ~ name ~ " @" ~ me.handle ~ "] cannot start: " ~ reason);
    }

    /**
     * Start a queued session's turn. A session that may not start now is left queued with its input, and
     * `ended` is called at once.
     */
    void launch(SessionId id)
    {
        if (stopping || id in live)
        {
            if (stopping && ended !is null) ended(id);
            return;
        }
        auto s = company.sessions.get(id);
        const me = company.org.staff(s.staff_id);
        const name = "S-" ~ id.to!string, tag = "[" ~ name ~ " @" ~ me.handle ~ "] ";
        Nullable!Claim taken;
        string refusal;
        void none()
        {
            if (ended !is null) ended(id);
        }

        try
        {
            db.tx({
                s = company.sessions.get(id);
                // A pause commits in a transaction of its own: a turn is claimed only if none committed first.
                if (s.status != SessionStatus.queued || !company.sessions.hold().isNull) return;
                // A session that finds its account only now never starts on one that was disabled, nor on a substitute.
                if (s.account_id.isNull && s.runtime.isNull)
                {
                    auto role = s.position_id.isNull ? Nullable!Position.init : Nullable!Position(company.org.position(s.position_id.get));
                    refusal = company.runtimes.refusal(me, role);
                    if (refusal.length) return;
                    auto runs = company.runtimes.resolve(me, role);
                    auto account = runs.account.isNull ? company.accounts.fallback() : runs.account;
                    if (!account.isNull)
                    {
                        db.run("UPDATE sessions SET account_id=?, model=?, runtime=? WHERE id=?", account.get.id, runs.model, runs.provider, id);
                        s = company.sessions.get(id);
                    }
                }
                taken = claim(company, s, me, (const PendingNotice n) => addressed !is null && addressed(s.staff_id, n));
                // A session that starts settles any earlier failure to start one.
                db.run("UPDATE staff SET start_error=NULL, start_error_at=NULL WHERE id=? AND start_error IS NOT NULL", me.id);
            });
        }
        catch (StartupGuidanceError e)
        {
            blockOnGuidance(id, me, e.msg);
            return none();
        }
        if (refusal.length && startFailure !is null) startFailure(me.id, name ~ " is waiting: " ~ refusal);
        if (taken.isNull) return none();
        auto c = taken.get;
        foreach (line; c.diagnostics) log(tag ~ line);

        // Its account, backend and model are fixed when a session first runs: its transcript lives with that sign-in, and a resume must use the same.
        if (c.firstRun)
        {
            const token = secret(24);
            if (switchState(s)["from_session"].type != Json.Type.undefined && !s.runtime.isNull)
                db.run("UPDATE sessions SET token=? WHERE id=?", token, id);
            else
            {
                Nullable!string model = s.model;
                Nullable!AccountId account = s.account_id;
                string provider = s.runtime.get("");
                if (account.isNull || !provider.length)
                {
                    auto runs = company.runtimes.resolve(me, s.position_id.isNull ? Nullable!Position.init : Nullable!Position(company.org.position(s.position_id.get)));
                    auto chosen = runs.account.isNull ? company.accounts.fallback() : runs.account;
                    model = runs.model;
                    provider = runs.provider;
                    account = chosen.isNull ? Nullable!AccountId.init : Nullable!AccountId(chosen.get.id);
                }
                db.run("UPDATE sessions SET model=?, account_id=?, runtime=?, token=? WHERE id=?", model, account, provider, token, id);
            }
            company.events.emit(Emit(type: "session.started", entity: company.refer(id), actor: me.id, lazyForManagers: true,
                summary: name ~ " started for @" ~ me.handle ~ (s.ticket_id.isNull ? "" : " on T-" ~ s.ticket_id.get.to!string)));
        }
        s = company.sessions.get(id);

        // A change of model or account waiting for this turn.
        if (company.control.moveWaits(s))
        {
            try
            {
                // What the session's client wrote must be in the record before its history is read from there.
                capture(s);
                auto moved = company.control.applyPending(id, c.home);
                if (!moved.isNull && moved.get.note.length)
                {
                    c.prompt = moved.get.note ~ "\n\n" ~ c.prompt;
                    c.wake ~= WakeCause.switch_;
                    // Kept before any backend is called: a restart from here on queues the turn again with this cause.
                    auto active = parseJsonString(company.sessions.get(id).active_prompt.get("{}"));
                    active["wake"] = Json(c.wake.map!(w => Json(cast(string) w)).array);
                    db.run("UPDATE sessions SET active_prompt=? WHERE id=?", active.toString, id);
                    note(id, moved.get.line);
                }
            }
            catch (Exception e)
            {
                log(tag ~ "could not switch: " ~ e.msg);
                note(id, "SWITCH FAILED " ~ e.msg);
                try company.control.moveFailed(id, e.msg);
                catch (Exception failed) log(tag ~ "could not drop the switch: " ~ failed.msg);
            }
            s = company.sessions.get(id);
        }

        // A session whose account now signs in elsewhere cannot be resumed where it ran.
        try
        {
            const told = company.control.rebindProfile(id);
            if (told.length)
            {
                c.prompt = told ~ "\n\n" ~ c.prompt;
                note(id, "PROFILE CHANGED: its account now points to another native profile; continuing in a new session of its backend with the recorded history");
                s = company.sessions.get(id);
            }
        }
        catch (Exception e) log(tag ~ "could not follow its account to another profile: " ~ e.msg);

        auto l = new Live;
        l.staff = me.id;
        l.claim = c;
        l.chats = c.chats.dup;
        live[id] = l;

        TurnSpec spec;
        try
        {
            company.control.checkExecution(s);
            const account = s.account_id.isNull ? Nullable!Account.init : Nullable!Account(company.accounts.get(s.account_id.get));
            // Where this turn's session of the backend lives, so that it is reopened only while its account still points there.
            if (!account.isNull) db.run("UPDATE sessions SET native_profile=? WHERE id=?", nativeProfile(account.get), id);
            const unread = db.get("SELECT 1 FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND n.read_at IS NULL AND e.type=? LIMIT 1", me.id, BROADCAST_TYPE).found;
            // What the host enforces is said once, with the turn it takes effect in.
            const access = network(s, me);
            const told = s.network_told.get(null);
            if (told != access.label && !(told is null && access.label == "Network on")) l.network = access.label;
            const w = company.workdirs.workspace(s);
            const folders = serializeToJsonString(w.additionalWorkdirs);
            if (folders != s.workdirs_told.get("[]")) l.workdirs = folders;
            spec.prompt = c.prompt ~ (unread ? "\n\n" ~ ANNOUNCEMENTS : "")
                ~ (l.network.length ? "\n\n[Host] Network access for this session: " ~ l.network ~ "." : "")
                ~ (l.workdirs.length ? "\n\n[Project, worker and session write folders for this turn: " ~ l.workdirs ~ ". Home and other grants are separate.]" : "");
            spec.home = c.home;
            // A session taken in from outside carries on where it was run, while that folder is its worker's.
            spec.cwd = company.workdirs.launchDir(s, c.home);
            spec.additionalDirs = w.additionalDirectories.dup;
            if (company.workdirs.confined)
            {
                spec.sight = Sight(true, w.writable ~ spec.cwd, company.workdirs.readable.dup, company.workdirs.protected_ ~ company.workdirs.serverFiles);
                if (showsMirrors !is null) showsMirrors(s, spec.sight);
            }
            spec.guidance = company.startup.guidance(s, me, w);
            auto backend = agentBackend(s.runtime.get("claude"));
            const state = switchState(s);
            // With no model of its own a session takes the host's, unless it was moved to its account's own default.
            spec.clientModel = state["backend_default"].type == Json.Type.bool_ && state["backend_default"].get!bool;
            spec.model = s.model.get("");
            if (!spec.model.length && !spec.clientModel && backend !is null && backend.hostModelVariable.length)
            {
                import headcount.config : configured;

                spec.model = configured(backend.hostModelVariable, "");
            }
            // A hold can arrive after the claim, and a switch that failed leaves the turn on the account it was leaving.
            if (!account.isNull && !company.accounts.pause(account.get, spec.model).isNull)
            {
                l.carried = true;
                TurnResult waits = {error: "aborted by host", unanswered: [Unanswered(c.prompt, c.chats.map!(chat => chat.value).array)]};
                return finished(id, waits);
            }
            const effort = company.sessions.effort(s);
            spec.effort = effort.value.get("");
            // The effort the backend is sent is kept with the prompt in hand: a later change of setting applies to the next turn.
            auto active = parseJsonString(s.active_prompt.get("{}"));
            active["effort"] = Json(["value": effort.value.isNull ? Json(null) : Json(effort.value.get),
                "default_effort": effort.default_effort.isNull ? Json(null) : Json(effort.default_effort.get)]);
            db.run("UPDATE sessions SET active_prompt=? WHERE id=?", active.toString, id);
            // Said once for each effort that could not be had.
            if (effort.unsupported.isNull) effortSaid.remove(id);
            else if (effortSaid.get(id, null) != effort.unsupported.get && (effortSaid[id] = effort.unsupported.get).length)
                log(tag ~ `effort "` ~ effort.unsupported.get ~ `" unavailable for ` ~ s.model.get("the active model") ~ "; using runtime default");
            spec.resume = s.sdk_session_id.get("");
            // A copy the company made of a session it took in is its own to take out of the client's archive, on the account it was made with.
            spec.ownedResume = spec.resume.length && s.import_fork.get("") == spec.resume && !account.isNull && !s.import_account_id.isNull && account.get.id == s.import_account_id.get;
            if (!account.isNull && account.get.kind == AccountKind.profile) spec.profile = profileDir(account.get);
            spec.env = environmentFor(c.home, account);
            spec.network = access.on;
            {
                import std.file : thisExePath;
                import headcount.company.roles : accessOf;

                spec.confined = !accessOf(me, company.startup.roleOf(s, me)).shell.fullAccess;
                // A client that starts its own tool server is given this program, and what names the session to it.
                auto context = db.context;
                if (context !is null)
                {
                    spec.toolServer = [thisExePath(), "mcp"];
                    {
                        import headcount.tools.mcp : TOOL_SCHEMA_LOOKUP;

                        auto caller = Caller(company, me.id, id);
                        spec.tools = TOOL_SCHEMA_LOOKUP ~ tools.offered(caller).map!(t => t.name).array;
                    }
                    spec.toolEnv = ["HARNESS_HOME": context.home, "HARNESS_COMPANY": context.id, "HARNESS_SESSION": id.to!string,
                        "HARNESS_TOKEN": db.get("SELECT token FROM sessions WHERE id=?", id)["token"].get!string];
                }
            }
            // A session moved to a backend that is handed its history as items starts its new session of it with them.
            const seed = state["seed"];
            if (!spec.resume.length && backend !is null && seed.type == Json.Type.object && seed["from_nid"].type == Json.Type.string)
            {
                const from = seed["from_nid"].get!string;
                l.seedKind = seed["mode"].type == Json.Type.string ? seed["mode"].get!string : "translated";
                if (backend.historyInPrompt)
                {
                    l.seedKind = "prompt";
                    auto earlier = company.records.history(id.value, from, true, true);
                    if (!earlier.length) throw new Exception("The record no longer holds the history for this " ~ backend.label ~ " switch.");
                    spec.history = inPrompt(earlier, id, "carried over from the previous runtime session");
                    // The client that holds a session taken in can make a copy of it, while it is signed in as it was then.
                    if (from == s.import_source.get("") && !account.isNull && nativeProfile(account.get) == s.import_profile.get("")) spec.forks = from;
                    l.seeded = earlier.length;
                }
                else
                {
                    spec.history = l.seedKind == "raw" ? backend.carried(company.records.lineage(id.value, from), false)
                        : backend.retold(company.records.history(id.value, from, true, true));
                    l.seeded = spec.history.length;
                }
            }
            log(tag ~ "turn " ~ (s.turns + 1).to!string ~ " (" ~ s.runtime.get("claude") ~ (spec.model.length ? " " ~ spec.model : "")
                ~ (account.isNull ? "" : ", " ~ account.get.name) ~ ") ← " ~ firstLine(c.prompt));
            note(id, "PROMPT " ~ spec.prompt);
            restore(s, spec);
            l.awaited[0] = Awaited(c.notices, sending(s, spec.prompt));
            l.turn = make(s, spec, new Port(this, id, me.id));
            // Only bookkeeping: a turn starts whatever becomes of it.
            try
                if (plans !is null && !account.isNull) l.cluster = plans.join(account.get);
            catch (Exception e) log(tag ~ "what the turn uses of its plan is not measured: " ~ e.msg);
        }
        catch (Exception e)
        {
            // No backend saw this work. It is kept, and trying again would fail the same way.
            l.carried = true;
            TurnResult failed = {error: e.msg, notRetryable: true, unanswered: [Unanswered(c.prompt, c.chats.map!(chat => chat.value).array)]};
            return finished(id, failed);
        }
        auto turn = l.turn;
        background({
            TurnResult result;
            try result = turn.run();
            catch (Throwable t) result.error = t.msg;
            // What its client wrote last is taken in here, so that the host has nothing long to read when it settles the turn.
            try
            {
                Session s;
                string file;
                mail.ask({
                    s = company.sessions.get(id);
                    file = transcriptOf(s);
                });
                if (file.length) company.records.capture(id.value, agentBackend(s.runtime.get("claude")), s.sdk_session_id.get, file);
            }
            catch (Exception) {} // `finished` takes it, or says why it cannot
            mail.send({ finished(id, result); });
        });
    }

    private static string firstLine(string text)
    {
        import std.string : indexOf;

        const end = text.indexOf('\n');
        const line = end < 0 ? text : text[0 .. end];
        return line.length > 120 ? line[0 .. 120] : line;
    }

    /**
     * Hand a message to a session's turn in progress. `asPrompt` is how it reads as a prompt of its own. False when
     * no turn is there to take it. It cancels nothing the agent has under way.
     */
    bool steer(SessionId id, string text, string asPrompt, ConversationId[] chats, const NoticeId[] carried = null) => put(id, text, false, asPrompt, chats, carried);

    private bool put(SessionId id, string text, bool urgent, string asPrompt, ConversationId[] chats, const NoticeId[] carried)
    {
        auto l = id in live;
        if (l is null || l.turn is null) return false;
        const receipt = ++l.receipts;
        Sending sent;
        try sent = sending(company.sessions.get(id), text, true);
        catch (Exception) {} // the notices are still received; only their place in the record stays unknown
        l.awaited[receipt] = Awaited(carried.dup, sent);
        if (!l.turn.steer(text, urgent, asPrompt, chats.map!(c => c.value).array, receipt))
        {
            l.awaited.remove(receipt);
            return false;
        }
        foreach (c; chats)
            if (!l.chats.canFind(c)) l.chats ~= c;
        note(id, "STEER " ~ text);
        return true;
    }

    /**
     * Stop the turns someone asked to have stopped, and those a pause is to stop now. To be called each pass,
     * before notices are delivered, and also while all agents are paused.
     */
    void watch()
    {
        if (stopping) return;
        foreach (row; db.all("SELECT s.id, a.handle FROM sessions s JOIN staff a ON a.id=s.interrupt_by WHERE s.status='running'"))
        {
            auto l = SessionId(row["id"].get!long) in live;
            if (l is null || l.interruptedBy.length) continue;
            l.interruptedBy = row["handle"].get!string;
            if (!l.forPause && l.turn !is null) l.turn.abort();
        }
        foreach (row; db.all("SELECT id, pause_now FROM sessions WHERE status='running' AND pause_now<>0"))
        {
            const id = SessionId(row["id"].get!long);
            auto found = id in live;
            if (found is null) continue;
            auto l = *found;
            db.run("UPDATE sessions SET pause_now=0 WHERE id=?", id);
            if (l.interruptedBy.length) continue;
            const mayStop = row["pause_now"].get!long == PauseAsk.stop;
            l.mayStop |= mayStop;
            // Already asked, and now wanted stopped: it has a while from here.
            if (l.asked) l.pauseBy = MonoTime.currTime + pausePatience;
            if (l.asked || askToPause(id, l))
            {
                l.forPause = true;
                continue;
            }
            if (!mayStop) continue; // it takes no messages: it ends its turn and then waits
            l.forPause = true;
            note(id, "PAUSED: stopping the turn in progress");
            log("[S-" ~ id.to!string ~ "] paused: stopping the turn in progress");
            if (l.turn !is null) l.turn.abort();
        }
        foreach (id, l; live)
        {
            if (!l.mayStop || !l.asked || l.interruptedBy.length || MonoTime.currTime < l.pauseBy) continue;
            l.asked = false;
            note(id, "PAUSED: the turn did not end when asked; stopping it");
            log("[S-" ~ id.to!string ~ "] paused: the turn did not end when asked; stopping it");
            if (l.turn !is null) l.turn.abort();
        }
        follow();
    }

    // Ask a running agent to pause. False when its turn takes no messages: then there is only stopping it.
    private bool askToPause(SessionId id, Live l)
    {
        if (pausePatience <= Duration.zero || l.turn is null || !put(id, PAUSE_ASK, true, PAUSE_ASK, null, null)) return false;
        l.asked = true;
        l.pauseBy = MonoTime.currTime + pausePatience;
        return true;
    }

    /// Ask every agent to pause, for the host to stand down, and start nothing new. A turn that cannot be asked is stopped.
    void quiet()
    {
        if (stopping) return;
        stopping = true;
        foreach (id, l; live)
            if (!l.asked && !askToPause(id, l) && l.turn !is null) l.turn.abort();
    }

    /**
     * Stop every turn, for the host to stand down. Each is settled as it ends; the caller keeps emptying the
     * mailbox until none is left.
     */
    void stop()
    {
        if (aborting) return;
        stopping = aborting = true;
        foreach (l; live.byValue)
        {
            l.asked = false;
            if (l.turn !is null) l.turn.abort();
        }
    }

    // The backend's own session is known: the session can be resumed from here on.
    private void began(SessionId id, string native, string model, string transcript)
    {
        const s = company.sessions.get(id);
        auto l = id in live;
        if (transcript.length) transcripts[native] = transcript;
        // The prompt goes to this session of the backend, after whatever of it the record already holds.
        if (l !is null)
            if (auto prompt = 0L in l.awaited) prompt.sent = Sending(native, company.records.held(id.value, native), company.records.seq(id.value), prompt.sent.text);
        if (native == s.sdk_session_id.get(""))
        {
            db.run("UPDATE sessions SET model=COALESCE(model, ?) WHERE id=?", model.length ? Nullable!string(model) : Nullable!string.init, id);
            return;
        }
        const kind = s.runtime.get("claude");
        auto backend = agentBackend(kind);
        db.tx({
            db.run("UPDATE sessions SET sdk_session_id=?, model=COALESCE(model, ?) WHERE id=?", native, model.length ? Nullable!string(model) : Nullable!string.init, id);
            // A session the company made is remembered with the profile it was made in, to be put away there when its agent retires.
            if (backend !is null && backend.archives && !s.account_id.isNull)
                db.run("INSERT INTO native_threads (runtime,thread_id,session_id,staff_id,account_id,profile,created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(profile, thread_id) DO NOTHING",
                    kind, native, id, s.staff_id, s.account_id.get, nativeProfile(company.accounts.get(s.account_id.get)), now());
            // The history it was to start with has been given.
            if (l !is null && l.seedKind.length)
            {
                auto state = switchState(company.sessions.get(id));
                state.remove("seed");
                db.run("UPDATE sessions SET switch_json=? WHERE id=?", state.length ? Nullable!string(state.toString) : Nullable!string.init, id);
            }
        });
        try
        {
            const runs = model.length ? Json(model) : s.model.isNull ? Json(null) : Json(s.model.get);
            company.records.mark(id.value, Json(["type": Json("segment"), "runtime": Json(kind), "nid": Json(native), "model": runs]).toString);
            if (l !is null && l.lost.length)
                company.records.mark(id.value, Json(["type": Json("restore"), "from_nid": Json(l.lost), "items": Json(cast(long) l.recalled)]).toString);
        }
        catch (Exception) {}
        if (l !is null && l.seedKind.length) note(id, "SEEDED the new thread with " ~ l.seeded.to!string ~ " item(s) of history (" ~ l.seedKind ~ ")");
    }

    // The backend's client put another model in the place of the one it was given. Returns the change as the record is to show it; null for none.
    private string modelMoved(SessionId id, const ModelChange change)
    {
        auto l = id in live;
        if (l is null) return null;
        try
        {
            // A client may say it at every request of the turn that meets the same outage.
            const which = change.from ~ " " ~ change.to, again = !change.lasts && (which in (*l).moves) !is null;
            const moved = again ? Json.undefined : company.control.movedByClient(id, change);
            if (again || moved.type == Json.Type.object) (*l).movedTo = change.to;
            if (moved.type != Json.Type.object) return null;
            if (!change.lasts) (*l).moves[which] = true;
            note(id, "MODEL " ~ moved["text"].get!string);
            log("[S-" ~ id.to!string ~ "] " ~ moved["text"].get!string);
            return moved.toString;
        }
        catch (Exception e)
        {
            log("[S-" ~ id.to!string ~ "] could not take up its change of model: " ~ e.msg);
            return null;
        }
    }

    // What the record holds now, to say later where a text sent now stands in it. `fresh`: first take in what the client has written.
    private Sending sending(const Session s, string text, bool fresh = false)
    {
        const native = s.sdk_session_id.get("");
        if (fresh && native.length)
        {
            try capture(s);
            catch (Exception) {} // an older count only widens where the text is looked for
        }
        return Sending(native, native.length ? company.records.held(s.id.value, native) : 0, company.records.seq(s.id.value), text);
    }

    // A backend took a text in: the notices it carried are received, where the backend says its entry will be.
    private void received(SessionId id, long receipt, string mark)
    {
        auto found = id in live;
        if (found is null) return;
        auto l = *found;
        auto waiting = receipt in l.awaited;
        if (waiting is null) return;
        const a = *waiting;
        l.awaited.remove(receipt);
        if (receipt == 0)
        {
            l.promptReceived = true;
            if (l.cluster) plans.prompted(l.cluster);
        }
        if (!a.notices.length) return;
        try
        {
            auto backend = agentBackend(company.sessions.get(id).runtime.get("claude"));
            company.events.receive(a.notices, id, backend is null ? null : backend.placed(a.sent, mark, true));
        }
        catch (Exception e) log("[S-" ~ id.to!string ~ "] could not record notice delivery: " ~ e.msg);
    }

    // What the record holds of a backend session its client has lost, as items a new one can be given.

    private string[] recall(SessionId id, string lost)
    {
        const s = company.sessions.get(id);
        auto backend = agentBackend(s.runtime.get("claude"));
        if (backend is null) return null;
        try capture(s);
        catch (Exception) {}
        string[] items;
        if (backend.historyInPrompt)
        {
            // What the lost session's own part of the record holds, the history it was itself begun with included.
            auto earlier = company.records.history(id.value, lost);
            if (earlier.length) items = inPrompt(earlier, id, "restored from this session's record because " ~ backend.label ~ " no longer had the session");
        }
        else items = backend.carried(company.records.lineage(id.value, lost));
        if (!items.length) return null;
        log("[S-" ~ id.to!string ~ "] " ~ backend.label ~ " no longer has thread " ~ lost ~ "; restoring it from the record (" ~ items.length.to!string ~ " items)");
        if (auto l = id in live)
        {
            l.lost = lost;
            l.recalled = items.length;
        }
        return items;
    }

    // A history for a backend that is given it in its prompt: the text to put before the prompt, then each entry as the record holds it.
    private static string[] inPrompt(const Turnlet[] earlier, SessionId id, string why)
    {
        import headcount.agent.record : seedText;

        return seedText(earlier, id.value, why) ~ earlier.map!(t => t.json).array;
    }

    // What a turn saw of a session whose client keeps no transcript to read, into the record.
    private void wrote(SessionId id, string native, const string[] entries, bool seeded)
    {
        const kind = company.sessions.get(id).runtime.get("claude");
        try company.records.addEntries(id.value, kind, native, seeded ? entries.map!(e => e[0 .. $ - 1] ~ `,"seeded":true}`).array : entries);
        catch (Exception e) log("[S-" ~ id.to!string ~ "] could not update its record: " ~ e.msg);
    }

    // Why a session may not write to a path; empty when it may.
    private string refusal(SessionId id, string path)
    {
        const s = company.sessions.get(id);
        if (path.length && company.workdirs.mayWrite(s, path)) return null;
        const dirs = company.workdirs.workspace(s).writable;
        return (path.length ? path : "(no path)") ~ " is outside your workspace. You may write in your home directory and your assigned-ticket/operator-configured work directories ("
            ~ dirs.join(", ") ~ "). If the task needs another location, ask the ticket owner to grant it, or escalate.";
    }

    // Where the backend's client writes a session: where it said it does, else where its sessions are kept. Null when nowhere yet.
    private string transcriptOf(const Session s)
    {
        const native = s.sdk_session_id.get("");
        if (!native.length || s.home_dir.get("").length == 0) return null;
        auto backend = agentBackend(s.runtime.get("claude"));
        if (backend is null) return null;
        if (auto said = native in transcripts) return *said;
        const profile = company.workdirs.confined ? ownProfile(s.home_dir.get, backend.id)
            : s.account_id.isNull ? backend.defaultProfileDir() : profileDir(company.accounts.get(s.account_id.get));
        auto files = backend.transcripts(native, s.launch_cwd.get(s.home_dir.get), profile).files;
        return files.length ? files[0] : null;
    }

    // What the backend's client wrote of the session goes into the record, which is the copy that lasts.
    private void capture(const Session s)
    {
        const file = transcriptOf(s);
        if (!file.length) return;
        company.records.capture(s.id.value, agentBackend(s.runtime.get("claude")), s.sdk_session_id.get, file);
        transcripts[s.sdk_session_id.get] = file;
    }

    // A turn's writing is taken into the record as it goes, so that the record shows a turn in progress to whoever reads it.
    private void follow()
    {
        import core.time : MonoTime;
        import std.file : exists, getSize;

        const at = MonoTime.currTime;
        foreach (id, l; live)
        {
            if (l.following || at < l.followDue) continue;
            l.followDue = at + FOLLOW_EVERY;
            try
            {
                const s = company.sessions.get(id);
                const file = transcriptOf(s);
                if (!file.length || !file.exists) continue;
                const size = getSize(file);
                if (size == l.followed) continue;
                l.followed = size;
                transcripts[s.sdk_session_id.get] = file;
                take(l, s.id, agentBackend(s.runtime.get("claude")), s.sdk_session_id.get, file);
            }
            catch (Exception) {} // it is taken whole when the turn ends
        }
    }

    // On another thread: the first time, all of a long transcript is read. A function of its own, for each round of a loop its own delegate.
    private void take(Live l, SessionId id, const AgentBackend backend, string native, string file)
    {
        l.following = true;
        background({
            try company.records.capture(id.value, backend, native, file);
            catch (Exception) {} // it is taken whole when the turn ends
            mail.send({ l.following = false; });
        });
    }

    // A session is resumed from what its client wrote. Where that file is not there, on another account's profile, in the
    // one a confined session has for itself, or after a history was written out for it, it is put there from the record.
    private void restore(const Session s, const TurnSpec spec)
    {
        import std.file : exists, mkdirRecurse, write;
        import std.path : buildPath, dirName, relativePath, stripExtension;
        import headcount.beneath : writeBeneath;

        if (!spec.resume.length) return;
        auto backend = agentBackend(s.runtime.get("claude"));
        if (backend is null) return;
        const shared_ = spec.profile.length ? spec.profile : backend.defaultProfileDir(), own = ownProfile(spec.home, backend.id);
        const confined = company.workdirs.confined;
        if (confined) ownFolder(spec.home, backend.id);
        const profile = confined ? own : shared_;
        const file = backend.resumeFile(spec.resume, spec.cwd, profile);
        if (!file.length) return bring(s, backend, spec, confined ? shared_ : own, profile);
        if (file.exists) return;
        auto lines = company.records.lines(s.id.value).filter!(l => l.src == backend.id && l.nid == spec.resume).array;
        const written = lines.filter!(l => !l.sub.length).map!(l => l.e.text).array;
        if (!written.length) return;
        void put(string path, const string[] entries)
        {
            const text = entries.join("\n") ~ "\n";
            if (confined) return writeBeneath(profile, path.relativePath(profile), text);
            mkdirRecurse(dirName(path));
            write(path, text);
        }

        // Its subagents' transcripts lie beside it, each under its own name. Its own comes last: where that is, the others are there too.
        string[][string] others;
        foreach (l; lines)
            if (l.sub.length) others[l.sub] ~= l.e.text;
        foreach (sub, entries; others) put(buildPath(file.stripExtension, sub ~ ".jsonl"), entries);
        put(file, written);
        note(s.id, "RESTORED the session's transcript from its record");
    }

    // A backend that is not given a transcript from the record finds the one its client wrote before the session was confined, or since:
    // it is copied from the one profile to the other, with those of the sessions it was forked from, which it names and does not repeat.
    private void bring(const Session s, const AgentBackend backend, const TurnSpec spec, string from, string to)
    {
        import std.file : exists;
        import headcount.agent.codexforks : ForkHistoryError;
        import headcount.beneath : NotBeneath;

        const key = s.id.to!string ~ " " ~ spec.resume ~ " " ~ to;
        if (key in brought) return;
        if (from.exists)
        {
            try
                if (backend.carry(spec.resume, from, to)) note(s.id, "COPIED the session's transcript to the profile it runs on now");
            catch (ForkHistoryError e) return log("[S-" ~ s.id.to!string ~ "] its transcript is not whole in the profile it runs on now: " ~ e.msg);
            catch (NotBeneath e) return log("[S-" ~ s.id.to!string ~ "] its transcript is not whole in the profile it runs on now: " ~ e.msg);
        }
        brought[key] = true;
    }

    private void finished(SessionId id, TurnResult r)
    {
        auto found = id in live;
        if (found is null) return;
        auto l = *found;
        live.remove(id);
        const name = "S-" ~ id.to!string;
        Nullable!long ledger;
        try
        {
            try
            {
                const s = company.sessions.get(id);
                capture(s);
                if (s.sdk_session_id.get("").length) company.records.turnEnded(id.value, s.sdk_session_id.get);
            }
            catch (Exception e) log("[" ~ name ~ "] could not take its transcript into the record: " ~ e.msg);

            Outcome o;
            o.error = r.error;
            o.notRetryable = r.notRetryable;
            o.transient = r.transient || isTransientError(r.error);
            if (!r.limit.isNull)
            {
                o.limited = true;
                o.limit = r.limit.get;
            }
            foreach (u; r.unanswered)
            {
                if (u.text == PAUSE_ASK) continue; // nothing to answer once the turn is over
                o.unanswered ~= u.text;
                // Each message's chats travel with it, once.
                foreach (chat; u.chats)
                    if (!o.unansweredChats.canFind(ConversationId(chat))) o.unansweredChats ~= ConversationId(chat);
            }
            o.answeredChats = r.answeredChats.map!(chat => ConversationId(chat)).array;
            o.totals = r.totals;
            o.spend = r.spend;
            o.cache = r.cache;
            o.model = l.movedTo;
            o.stop = r.stop;
            Stopped stopped = {hostStopping: stopping, forPause: l.forPause, asked: l.asked, interruptedBy: l.interruptedBy, carried: l.carried, promptReceived: l.promptReceived};
            // A backend that cannot say when it took the prompt in has it once the turn ends without handing it back.
            if (auto prompt = 0L in l.awaited)
            {
                auto backend = agentBackend(company.sessions.get(id).runtime.get("claude"));
                if (backend !is null) stopped.promptPlace = backend.placed(prompt.sent, null, false);
            }
            // Only a turn that finished has shown the agent these lines; a failed one says them again.
            if (!r.error.length)
            {
                if (l.workdirs.length) db.run("UPDATE sessions SET workdirs_told=? WHERE id=?", l.workdirs, id);
                if (l.network.length) db.run("UPDATE sessions SET network_told=? WHERE id=?", l.network, id);
            }
            auto settled = settle.settle(id, company.org.staff(l.staff), l.claim, o, stopped, l.chats);
            ledger = settled.ledger;
            if (settled.home.length)
            {
                try
                {
                    auto gone = company.homeCleanup.tearDown(settled.home);
                    if (!gone.removed && gone.kept.length) log("[" ~ name ~ "] its home is kept: " ~ gone.kept);
                }
                catch (Exception e) log("[" ~ name ~ "] could not remove its home: " ~ e.msg);
            }
        }
        catch (Exception e) log("[" ~ name ~ "] could not settle its turn: " ~ e.msg);
        try
            if (l.cluster) plans.leave(l.cluster, ledger);
        catch (Exception e) log("[" ~ name ~ "] what its turn used of its plan could not be recorded: " ~ e.msg);
        if (ended !is null) ended(id);
    }

    // What a turn's thread asks of the host, each through the mailbox.
    private static final class Port : TurnSink
    {
        private Turns turns;
        private SessionId session;
        private StaffId staff;

        this(Turns turns, SessionId session, StaffId staff)
        {
            this.turns = turns;
            this.session = session;
            this.staff = staff;
        }

        void started(string native, string model, string transcript)
        {
            turns.mail.ask({ turns.began(session, native, model, transcript); });
        }

        string[] recall(string lost)
        {
            string[] items;
            turns.mail.ask({ items = turns.recall(session, lost); });
            return items;
        }

        void note(string line)
        {
            turns.mail.send({ turns.note(session, line); });
        }

        void wrote(string native, const string[] entries, bool seeded)
        {
            turns.mail.send({ turns.wrote(session, native, entries, seeded); });
        }

        Nullable!Json tools(Json message)
        {
            // A long record is read here, before the host is asked for a page of it.
            if (const id = recordAsked(message))
            {
                try turns.company.records.history(id);
                catch (Exception) {}
            }
            // Work a tool queued for the host is waited for here, on the turn's thread: the host goes on meanwhile.
            return turns.tools.handleWaiting(message, (scope void delegate(ref Caller) part) {
                turns.mail.ask({
                    auto caller = Caller(turns.company, staff, session);
                    part(caller);
                });
            });
        }

        string refusal(string path)
        {
            string why;
            turns.mail.ask({ why = turns.refusal(session, path); });
            return why;
        }

        bool held()
        {
            bool yes;
            turns.mail.ask({ yes = !turns.company.sessions.hold().isNull; });
            return yes;
        }

        bool keepsBack()
        {
            bool yes;
            turns.mail.ask({
                auto l = session in turns.live;
                yes = l !is null && l.cluster && turns.plans.keepsBack(l.cluster);
            });
            return yes;
        }

        void usageMoved()
        {
            turns.mail.send({ if (turns.usageMoved !is null) turns.usageMoved(); });
        }

        void modelMoved(const ModelChange change)
        {
            string marker;
            turns.mail.ask({ marker = turns.modelMoved(session, change); });
            if (!marker.length) return;
            // It names the entry it stands before, whichever of the two the record gets first.
            try turns.company.records.mark(session.value, marker);
            catch (Exception e)
            {
                const why = e.msg;
                turns.mail.send({ turns.log("[S-" ~ session.to!string ~ "] its change of model is missing from its record: " ~ why); });
            }
        }

        void received(long receipt, string mark)
        {
            turns.mail.send({ turns.received(session, receipt, mark); });
        }
    }
}

unittest
{
    import core.time : seconds;
    import std.file : exists, rmdirRecurse, tempDir;
    import std.path : buildPath;

    import headcount.agent : Totals;
    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire, StaffPatch;
    import headcount.company.roles : accessOf;
    import headcount.company.types : Change;
    import headcount.tools : allTools;

    assert(secret(24).length == 48 && secret(24) != secret(24));

    const root = buildPath(tempDir, "headcount-run-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    auto company = testCompany();
    scope (exit) company.close();
    company.db.context = new CompanyContext(root, "main");
    company.accounts.hostAccount = "";
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    company.db.run("UPDATE notices SET delivered_at=? WHERE staff_id=?", now(), ada);
    company.db.run("UPDATE staff SET persona='Careful.' WHERE id=?", ada);

    // A backend played by hand: it does on its own thread what the test tells it to, through the sink it was given.
    static final class Play : LiveTurn
    {
        TurnSpec spec;
        TurnSink sink;
        TurnResult delegate(Play) script;
        shared bool aborted;
        string[] steered;
        size_t urgent; // how many of those might cut in
        TurnResult run() => script(this);
        long[] receipts;
        bool steer(string text, bool urgent, string asPrompt, long[] chats, long receipt)
        {
            steered ~= text;
            this.urgent += urgent;
            receipts ~= receipt;
            return true;
        }
        void abort()
        {
            import core.atomic : atomicStore;

            atomicStore(aborted, true);
        }
    }

    string[] logged, notes;
    SessionId[] over;
    auto settle = new Settle(company, (string line) { logged ~= line; }, (SessionId s, string line) { notes ~= line; });
    auto turns = new Turns(company, settle, new McpServer(allTools()), (string line) { logged ~= line; }, (SessionId s, string line) { notes ~= line; });
    turns.ended = (SessionId s) { over ~= s; };
    Play last;
    TurnResult delegate(Play) script;
    auto real_ = turns.make;
    turns.make = (const Session s, TurnSpec spec, TurnSink sink) {
        last = new Play;
        last.spec = spec;
        last.sink = sink;
        last.script = script;
        return cast(LiveTurn) last;
    };
    // The host's part: empty the mailbox until the turn has been settled.
    void serve()
    {
        const had = over.length;
        while (over.length == had)
        {
            assert(turns.mail.wait(20.seconds), "the turn never ended");
            turns.mail.drain();
        }
    }

    SessionId queue(string prompt) => SessionId(company.db.insert("INSERT INTO sessions (staff_id,status,prompt,created_at,updated_at) VALUES (?,'queued',?,?,?)", ada, prompt, now(), now()));
    auto row(SessionId id) => company.sessions.get(id);

    // A turn that finishes: the backend's session is recorded, its tools are answered as the agent, and the session goes idle with its spend on the ledger.
    string whoami, denied, allowed;
    // What the host told it rides in the prompt, and is received when the backend says it took the prompt in.
    NoticeId tell(string summary)
    {
        company.events.emit(Emit(type: "ticket.updated", entity: company.refer(Entity.ticket, 1), actor: manu, summary: summary, notify: [ada]));
        return NoticeId(company.db.get("SELECT max(id) id FROM notices WHERE staff_id=?", ada)["id"].get!long);
    }

    auto notice(NoticeId n) => company.db.get("SELECT delivered_at, carried_session, received_session, received_at, received_ref FROM notices WHERE id=?", n);
    const riding = tell("The rows changed.");
    script = (Play p) {
        p.sink.started("native-1", "opus", null);
        p.sink.received(0, "u-1");
        p.sink.note("THINKS Counting.");
        auto reply = p.sink.tools(Json(["jsonrpc": Json("2.0"), "id": Json(1), "method": Json("tools/call"), "params": Json(["name": Json("whoami"), "arguments": Json.emptyObject])]));
        whoami = reply.get["result"]["content"][0]["text"].get!string;
        denied = p.sink.refusal(buildPath(root, "elsewhere", "x.txt"));
        allowed = p.sink.refusal(buildPath(p.spec.home, "notes.txt"));
        TurnResult r = {completed: true, totals: Nullable!Totals(Totals(Nullable!double(0.25), Nullable!long(100), Nullable!long(10)))};
        return r;
    };
    const first = queue("Count the rows.");
    turns.launch(first);
    assert(turns.busy == 1 && row(first).status == SessionStatus.running && company.db.get("SELECT token FROM sessions WHERE id=?", first)["token"].get!string.length == 48 && row(first).runtime.get == "claude");
    serve();
    auto s = row(first);
    assert(turns.busy == 0 && over == [first] && s.status == SessionStatus.idle && s.sdk_session_id.get == "native-1" && s.model.get == "opus" && s.turns == 1 && s.cost_usd == 0.25);
    assert(last.spec.prompt.startsWith("Count the rows.") && last.spec.home == s.home_dir.get && last.spec.guidance.canFind("## You, specifically\nCareful.") && !last.spec.guidance.canFind("## Shell access") && !last.spec.resume.length
        && "GIT_CEILING_DIRECTORIES" in last.spec.env && !last.spec.env.byKey.any!(k => k.startsWith("HARNESS_")));
    assert(whoami.canFind("ada") && denied.canFind("is outside your workspace") && !allowed.length);
    assert(notes.canFind("THINKS Counting.") && notes.any!(n => n.startsWith("PROMPT Count the rows.")) && notes.any!(n => n.startsWith("TOOL whoami")));
    assert(company.db.get("SELECT 1 FROM events WHERE type='session.started' AND entity_id=?", first).found);
    assert(company.db.get("SELECT cost_usd FROM ledger WHERE session_id=?", first)["cost_usd"].get!double == 0.25);
    assert(last.spec.prompt.canFind("The rows changed.") && notice(riding)["received_session"] == first.value && notice(riding)["received_ref"] == `{"runtime":"claude","uuid":"u-1"}`);

    // Its next turn carries on in the backend's session. A message put in is charged to the turn; one it never took becomes the next prompt.
    company.db.run("UPDATE sessions SET status='queued', prompt='And the columns.' WHERE id=?", first);
    // A change in what the host enforces is said with the turn it takes effect in, and once.
    company.db.run("UPDATE positions SET network=0 WHERE slug='coder'");
    import core.atomic : atomicLoad, atomicStore;

    shared bool go;
    script = (Play p) {
        while (!atomicLoad(go)) Thread.sleep(1.seconds / 200);
        p.sink.received(p.receipts[0], "u-2");
        TurnResult r = {completed: true, unanswered: [Unanswered("As a prompt.", [7])]};
        return r;
    };
    turns.launch(first);
    assert(last.spec.resume == "native-1" && last.spec.model == "opus" && !last.spec.network
        && last.spec.prompt == "And the columns.\n\n[Host] Network access for this session: Web tools off (role); shell network not enforced on Claude.");
    // Two messages are put in, each with a notice the delivery pass claimed for the session. The backend takes the first.
    const took = tell("Taken."), left = tell("Left.");
    company.db.run("UPDATE notices SET claimed_session=? WHERE id IN (?,?)", first, took, left);
    assert(turns.steer(first, "[taken]", "Taken, as a prompt.", null, [took]));
    assert(turns.steer(first, "[notice]", "As a prompt.", [ConversationId(7)], [left]) && last.steered == ["[taken]", "[notice]"] && !last.urgent && !turns.steer(SessionId(999), "x", "x", null));
    atomicStore(go, true);
    serve();
    s = row(first);
    // The one it took is received where its client said; the other waits on the prompt it has become. Both are the session's no longer.
    assert(notice(took)["received_ref"] == `{"runtime":"claude","uuid":"u-2"}` && notice(took)["delivered_at"].type == Json.Type.string);
    assert(notice(left)["received_at"].type == Json.Type.null_ && notice(left)["carried_session"] == first.value && notice(left)["delivered_at"].type == Json.Type.string);
    assert(s.status == SessionStatus.queued && s.prompt.get == "As a prompt." && s.prompt_convs == "[7]" && s.turns == 2 && notes.canFind("STEER [notice]"));
    assert(company.events.carriedBy(first) == [left]);
    assert(s.network_told.get == "Web tools off (role); shell network not enforced on Claude");

    // An agent's own settings go before the role's, which others in it keep. Cleared, the role's apply again. Each change is said.
    const bee = company.org.hire(Hire(handle: "bee", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    auto may(StaffId who)
    {
        auto turn = row(first);
        turn.staff_id = who;
        return turns.network(turn, company.org.staff(who));
    }

    company.org.set("ada", StaffPatch(network: Change!bool.set(true)));
    assert(may(ada).on && !may(bee).on && may(ada).label == "Network on" && may(ada).label != s.network_told.get);
    company.db.run("UPDATE positions SET network=1, codex_sandbox='full' WHERE slug='coder'");
    company.org.set("ada", StaffPatch(network: Change!bool.set(false), codex_sandbox: Change!CodexSandbox.set(CodexSandbox.confined)));
    assert(!may(ada).on && may(bee).on && may(ada).label == "Web tools off (agent); shell network not enforced on Claude");
    auto coder = Nullable!Position(company.org.position("coder"));
    assert(!accessOf(company.org.staff(ada), coder).shell.fullAccess && accessOf(company.org.staff(bee), coder).shell.fullAccess);
    company.org.set("ada", StaffPatch(network: Change!bool.reset, codex_sandbox: Change!CodexSandbox.reset));
    assert(may(ada).on && accessOf(company.org.staff(ada), coder).shell.fullAccess);
    company.db.run("UPDATE positions SET network=0, codex_sandbox=NULL WHERE slug='coder'");

    // A turn someone asks to have stopped is told to stop, and the session goes idle whatever its backend then reports.
    company.db.run("UPDATE sessions SET prompt='Carry on.' WHERE id=?", first);
    script = (Play p) {
        while (!atomicLoad(p.aborted)) Thread.sleep(1.seconds / 200);
        TurnResult r = {error: "aborted by host"};
        return r;
    };
    turns.launch(first);
    turns.watch();
    assert(!atomicLoad(last.aborted) && last.spec.prompt == "Carry on.");
    company.db.run("UPDATE sessions SET interrupt_by=? WHERE id=?", manu, first);
    turns.watch();
    serve();
    s = row(first);
    assert(s.status == SessionStatus.idle && s.interrupt_by.isNull && notes.canFind("TOOL Turn interrupted by @manu"));
    // The stop discarded the prompt before the backend took it: what it carried was never received, and waits on nothing.
    assert(notice(left)["received_at"].type == Json.Type.null_ && notice(left)["carried_session"].type == Json.Type.null_);

    // Paused, an agent is asked to end its turn. When it does, it stands queued to carry on from there, and nothing was stopped under it.
    import headcount.host.turn : PAUSE_RESUME, PAUSED_RESUME;

    void pausing(PauseAsk how)
    {
        company.db.run("UPDATE sessions SET prompt='Carry on.', status='queued' WHERE id=?", first);
        turns.launch(first);
        company.db.run("UPDATE sessions SET pause_now=? WHERE id=?", cast(long) how, first);
        turns.watch();
    }

    script = (Play p) {
        while (!p.steered.length && !atomicLoad(p.aborted)) Thread.sleep(1.seconds / 200);
        return TurnResult.init;
    };
    pausing(PauseAsk.ask);
    serve();
    s = row(first);
    assert(last.steered == [PAUSE_ASK] && last.urgent == 1 && !atomicLoad(last.aborted));
    assert(s.status == SessionStatus.queued && s.prompt.get == PAUSED_RESUME && !s.pause_now && s.error.get("") == "" && s.prompt_wake.canFind("pause_resume"));

    // One that does not end its turn is left to it, unless the turn is to be stopped: then it is, once it has had its while.
    script = (Play p) {
        while (!atomicLoad(p.aborted)) Thread.sleep(1.seconds / 200);
        TurnResult r = {error: "aborted by host"};
        return r;
    };
    turns.pausePatience = 1.seconds / 50;
    pausing(PauseAsk.ask);
    Thread.sleep(1.seconds / 20);
    turns.watch();
    assert(last.steered == [PAUSE_ASK] && !atomicLoad(last.aborted));
    company.db.run("UPDATE sessions SET pause_now=? WHERE id=?", cast(long) PauseAsk.stop, first);
    turns.watch();
    assert(last.steered.length == 1 && !atomicLoad(last.aborted));
    Thread.sleep(1.seconds / 20);
    turns.watch();
    serve();
    s = row(first);
    assert(atomicLoad(last.aborted) && s.status == SessionStatus.queued && s.prompt.get.startsWith(PAUSE_RESUME));
    turns.pausePatience = 30.seconds;
    company.db.run("UPDATE sessions SET status='idle', prompt=NULL, prompt_convs='[]', prompt_wake='[]' WHERE id=?", first);

    // Its client moves it to another model: the turn is charged to that one, the record says where it happened, and the next turn asks for it.
    void carryOn()
    {
        company.db.run("UPDATE sessions SET prompt='Go on.', status='queued' WHERE id=?", first);
        turns.launch(first);
        serve();
        s = row(first);
    }

    script = (Play p) {
        p.sink.modelMoved(ModelChange("opus", "sonnet", "safeguards", null, true));
        TurnResult r = {completed: true};
        return r;
    };
    carryOn();
    assert(last.spec.model == "opus" && s.model.get == "sonnet" && notes.canFind("MODEL Moved from opus to sonnet: Anthropic's safeguards flagged a request."));
    auto chargedTo() => company.db.get("SELECT model FROM ledger WHERE session_id=? ORDER BY id DESC LIMIT 1", first)["model"].get!string;
    assert(chargedTo() == "sonnet" && company.records.lines(first.value)[$ - 1].e["type"].str == "model_moved");
    // One for a turn alone is charged to the model that answered, and the session keeps its own.
    script = (Play p) {
        foreach (request; 0 .. 2) p.sink.modelMoved(ModelChange("sonnet", "haiku", "overload"));
        TurnResult r = {completed: true};
        return r;
    };
    // Said twice in one turn it is told once; the next turn may tell it again.
    foreach (nth; 1 .. 3)
    {
        carryOn();
        assert(last.spec.model == "sonnet" && s.model.get == "sonnet" && chargedTo() == "haiku");
        assert(company.records.lines(first.value).count!(l => l.e["type"].str == "model_moved" && l.e["to"].str == "haiku") == nth);
        assert(company.db.get("SELECT COUNT(*) n FROM events WHERE type='session.model_moved' AND entity_id=?", first)["n"] == 1 + nth);
    }

    // A confined session's client has a profile of its own: what it wrote is taken from there, and what it is resumed from is put there.
    {
        import std.file : mkdirRecurse, readText, remove, write;
        import std.path : dirName;

        company.workdirs.confined = true;
        scope (exit) company.workdirs.confined = false;
        enum ENTRY = `{"type":"user","uuid":"c-1","message":{"role":"user","content":"Work apart."}}`;
        string file, found_;
        TurnResult played(Play p, bool writes)
        {
            file = agentBackend("claude").resumeFile("native-c", p.spec.cwd, ownProfile(p.spec.home, "claude"));
            if (writes)
            {
                mkdirRecurse(file.dirName);
                write(file, ENTRY ~ "\n");
            }
            else found_ = readText(file);
            p.sink.started("native-c", "opus", null);
            TurnResult r = {completed: true};
            return r;
        }

        script = (Play p) => played(p, true);
        const apart = queue("Work apart.");
        turns.launch(apart);
        serve();
        assert(company.records.lines(apart.value).any!(l => l.src == "claude" && l.nid == "native-c" && l.e["uuid"].str == "c-1"));
        remove(file);
        script = (Play p) => played(p, false);
        company.db.run("UPDATE sessions SET status='queued', prompt='Go on.' WHERE id=?", apart);
        turns.launch(apart);
        serve();
        assert(found_ == ENTRY ~ "\n" && row(apart).error.isNull);

        // Codex resumes from its own file alone, which follows its session into the profile it runs on, and back.
        const codex = queue("Port it."), real2 = buildPath(root, "codex-profile"), at = buildPath("sessions", "2027", "01", "rollout-1-t-1.jsonl");
        company.db.run("UPDATE sessions SET runtime='codex' WHERE id=?", codex);
        enum THREAD = `{"type":"session_meta","payload":{"id":"t-1"}}` ~ "\n";
        mkdirRecurse(buildPath(real2, at).dirName);
        write(buildPath(real2, at), THREAD);
        TurnSpec spec = {home: buildPath(root, "homes", "S-codex"), profile: real2, resume: "t-1"};
        spec.cwd = spec.home;
        turns.restore(row(codex), spec);
        const own = buildPath(ownProfile(spec.home, "codex"), at);
        assert(readText(own) == THREAD);
        write(own, THREAD ~ "{}\n");
        turns.restore(row(codex), spec);
        assert(readText(own) == THREAD ~ "{}\n");
        remove(buildPath(real2, at));
        company.workdirs.confined = false;
        turns.restore(row(codex), spec);
        assert(readText(buildPath(real2, at)) == THREAD ~ "{}\n");

        // A fork needs what it was forked from. Where that cannot be copied the fork is not there either, and the next turn copies both.
        enum BEGUN = `{"type":"session_meta","ordinal":0,"payload":{"id":"t-2"}}` ~ "\n";
        const forked = `{"type":"session_meta","ordinal":0,"payload":{"id":"t-3","history_mode":"paginated","history_base":{"thread_id":"t-2","end_ordinal_exclusive":1,"end_byte_offset":`
            ~ BEGUN.length.to!string ~ "}}}\n{}\n";
        const first_ = buildPath("sessions", "2027", "02", "rollout-2-t-2.jsonl"), fork = buildPath("sessions", "2027", "03", "rollout-3-t-3.jsonl"), mine = ownProfile(spec.home, "codex");
        foreach (part; [first_, fork]) mkdirRecurse(buildPath(real2, part).dirName);
        write(buildPath(real2, first_), BEGUN);
        write(buildPath(real2, fork), forked);
        company.workdirs.confined = true;
        spec.resume = "t-3";
        write(buildPath(mine, first_).dirName, "in the way");
        try turns.restore(row(codex), spec);
        catch (Exception) {}
        assert(!buildPath(mine, fork).exists);
        remove(buildPath(mine, first_).dirName);
        turns.restore(row(codex), spec);
        assert(readText(buildPath(mine, first_)) == BEGUN && readText(buildPath(mine, fork)) == forked);
        // One that a stop cut short is copied again.
        write(buildPath(mine, fork), forked[0 .. 9]);
        turns.brought = null;
        turns.restore(row(codex), spec);
        assert(readText(buildPath(mine, fork)) == forked);
        // One that does not fit what it was forked from there is looked at again on each turn, until it does.
        write(buildPath(mine, first_), `{"type":"session_meta"}` ~ "\n");
        turns.brought = null;
        foreach (i; 0 .. 2)
        {
            turns.restore(row(codex), spec);
            assert(!turns.brought.length);
        }
        remove(buildPath(mine, first_));
        turns.restore(row(codex), spec);
        assert(readText(buildPath(mine, first_)) == BEGUN && turns.brought.length == 1);
        company.db.run("UPDATE sessions SET status='done' WHERE id IN (?,?)", apart, codex);
    }

    // A backend that cannot take the turn fails the session, which keeps what it was given.
    const second = queue("Do the other thing.");
    turns.make = (const Session x, TurnSpec spec, TurnSink sink) { throw new Exception("No such client."); };
    turns.launch(second);
    s = row(second);
    assert(over[$ - 1] == second && turns.busy == 0 && s.status == SessionStatus.failed && s.error.get == "No such client." && s.prompt.get.startsWith("Do the other thing."));

    // Against the real client, when asked for: it costs a call to the model, so it is not part of the usual run.
    import std.process : environment;

    if (environment.get("HEADCOUNT_LIVE_CLAUDE", "").length)
    {
        import std.stdio : writeln;

        turns.make = real_;
        const live = queue("Call the whoami tool, then reply with your handle and nothing else.");
        notes = null;
        turns.launch(live);
        serve();
        s = row(live);
        writeln("live turn through the host: ", s.status, " error ", s.error, " cost ", s.cost_usd, " native ", s.sdk_session_id, " model ", s.model, "\n  ", notes.join("\n  "));
        assert(s.status == SessionStatus.idle && s.sdk_session_id.get("").length && s.cost_usd > 0 && notes.any!(n => n.startsWith("TOOL whoami")));
        assert(company.records.lines(live.value).length > 2);

        // Its client's own transcript gone, the session is resumed from the record.
        import std.file : remove;

        auto claude = agentBackend("claude");
        const file = claude.resumeFile(s.sdk_session_id.get, s.home_dir.get, claude.defaultProfileDir());
        assert(file.exists);
        remove(file);
        company.db.run("UPDATE sessions SET status='queued', prompt='Which tool did I ask you to call? Answer with its name only.' WHERE id=?", live);
        notes = null;
        turns.launch(live);
        serve();
        auto again = row(live);
        writeln("resumed from the record: ", again.status, " error ", again.error, " native ", again.sdk_session_id, "\n  ", notes.join("\n  "));
        assert(again.status == SessionStatus.idle && again.error.isNull && again.sdk_session_id == s.sdk_session_id && notes.canFind("RESTORED the session's transcript from its record")
            && notes.any!(n => n.startsWith("THINKS") && n.canFind("whoami")));
    }

    // A session whose account came under a hold after it was claimed is put back to wait, and no backend sees its prompt.
    {
        import core.time : hours;
        import std.datetime : Clock, UTC;

        import headcount.agent : AccountKind, QuotaHold;
        import headcount.company.accounts : AccountSpec;
        import headcount.db : timestamp;
        import headcount.host.turn : HOST_STOP_RESUME;

        AccountSpec held = {name: "held", provider: "claude", kind: AccountKind.profile, value: buildPath(root, "held-profile")};
        const account = company.accounts.define(held).id;
        company.accounts.setHolds(account, [QuotaHold((Clock.currTime(UTC()) + 5.hours).timestamp, "weekly limit")]);
        const waiting = queue("Hold on.");
        company.db.run("UPDATE sessions SET account_id=?, runtime='claude' WHERE id=?", account, waiting);
        const made = last;
        turns.launch(waiting);
        assert(last is made && turns.busy == 0 && row(waiting).status == SessionStatus.queued && row(waiting).prompt.get == HOST_STOP_RESUME ~ "\n\nHold on.");
    }

    // Nothing starts while all agents are paused, nor once the host is standing down.
    const third = queue("Later.");
    company.sessions.holdAll(manu, true);
    turns.launch(third);
    assert(row(third).status == SessionStatus.queued && over[$ - 1] == third);
    turns.stop();
    turns.launch(third);
    assert(turns.busy == 0);
}

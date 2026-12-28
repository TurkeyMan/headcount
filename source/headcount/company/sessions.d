/// Agent sessions: one run of a staff member, from queued to ended.
module headcount.company.sessions;

import std.algorithm : all, among, filter, map;
import std.array : array, join;
import std.conv : to;
import std.math : round;
import core.time : Duration;
import std.datetime.systime : Clock, SysTime;
import std.datetime.timezone : UTC;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.agent : Account, mergeWake, parseWake, WakeCause, Warmth;
import headcount.agent.selection : Selection;
import headcount.db : DB, now;
import headcount.company : Company, notPorted;
import headcount.company.runtimes : Effort;
import headcount.company.spend : Spent;
import headcount.company.types;

/// How much of a turn's input was read from the prompt cache, as its runtime reported it.
struct CacheUse
{
    string at, runtime;
    Nullable!string model;
    string scope_ = "turn aggregate";
    Nullable!double share; /// of the whole input; null when a count is missing or the input was empty
    Nullable!long input_total, tokens_in, cache_read, cache_write;
    string[] unreported; /// the counts the runtime did not give
    string[] notes;
}

/// A model and account a session is about to move to.
struct SwitchTarget
{
    Nullable!string model, account;
}

/// A session's moves between models and accounts: what is pending, and which sessions it came from and went to.
struct Switching
{
    Nullable!SwitchTarget pending, handover;
    Nullable!string from, to;
}

/// A model that a backend's client moved a session to by itself, for good.
struct ModelMove
{
    string from, to;
    string by; /// the backend
    string reason; /// as `ModelChange` gives it
    string text; /// the change and its reason in a sentence
    Nullable!string detail; /// the client's own words
    string at, session;
}

/// The move a session still stands by. None once another model was asked for.
Nullable!ModelMove modelMove(const Session x)
{
    const state = switchState(x), move = state["moved"], pending = state["pending"];
    if (move.type != Json.Type.object || (pending.type == Json.Type.object && pending["model"].type != Json.Type.undefined)) return Nullable!ModelMove.init;
    string said(string key) => move[key].type == Json.Type.string ? move[key].get!string : null;
    ModelMove m = {from: said("from"), to: said("to"), by: said("by"), reason: said("reason"), text: said("text"), at: said("at"), session: "S-" ~ x.id.to!string};
    if (said("detail").length) m.detail = said("detail");
    return m.to.length && m.to == x.model.get("") ? Nullable!ModelMove(m) : Nullable!ModelMove.init;
}

/// What the safeguards of a model's provider stopped a session for.
struct ProviderStop
{
    string provider; /// who runs the model, such as "OpenAI"
    string kind; /// what they took it for, such as "cyber"; "other" when they did not say
    string message; /// their words
    Nullable!string link; /// where they say more
    string at;
    Nullable!string doing; /// the ticket it was on, by its number and title
    string session;
}

/// The stop a session stands under: nothing runs in it until a person lets it go on. One that failed on such a stop, before they were kept apart, has it too.
Nullable!ProviderStop providerStop(const Session x)
{
    import headcount.agent : agentBackend, isSafetyStop, linkIn;

    const name = "S-" ~ x.id.to!string;
    Nullable!string some(string v) => v.length ? Nullable!string(v) : Nullable!string.init;
    if (x.status == SessionStatus.failed && isSafetyStop(x.error.get("")))
        return Nullable!ProviderStop(ProviderStop(agentBackend(x.runtime.get("claude")).maker, "other", x.error.get, some(linkIn(x.error.get)), x.ended_at.get(x.updated_at), Nullable!string.init, name));
    const stop = switchState(x)["provider_stop"];
    if (stop.type != Json.Type.object || !x.status.among(SessionStatus.queued, SessionStatus.running, SessionStatus.idle)) return Nullable!ProviderStop.init;
    string said(string key) => stop[key].type == Json.Type.string ? stop[key].get!string : null;
    return Nullable!ProviderStop(ProviderStop(said("provider"), said("kind"), said("message"), some(said("link")), said("at"), some(said("doing")), name));
}

/// A session as lists and pages show it.
struct SessionView
{
    string id;
    SessionStatus status;
    long turns;
    double cost_usd;
    Spent spend;
    Json selection; /// why its account and model were chosen, as recorded when they were
    Nullable!CacheUse cache;
    string resumable; /// "not_started", "resumable" or "ended": whether its conversation can be carried on
    Nullable!Warmth warmth;
    Nullable!string ticket, ticket_label, model, runtime, account;
    Effort effort;
    Nullable!string summary, error;
    bool interrupting, imported;
    Switching switching;
    Nullable!ModelMove model_moved;
    Nullable!ProviderStop provider_stop;
    long record_bytes;
}

/// One entry of a session's log: a prompt, a steer, a tool call, a use or a thought, with the lines that followed it.
struct LogEntry
{
    string at, kind, text;
}

/// The last `tail` entries of a session log. A line that starts no entry belongs to the one before it.
LogEntry[] parseLog(string text, long tail)
{
    import std.regex : ctRegex, matchFirst;
    import std.string : lineSplitter;

    LogEntry[] entries;
    foreach (line; text.lineSplitter)
    {
        auto m = line.matchFirst(ctRegex!`^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\] (PROMPT|STEER|TOOL|USES|THINKS) ?(.*)$`);
        if (!m.empty) entries ~= LogEntry(m[1], m[2], m[3]);
        else if (entries.length && line.length) entries[$ - 1].text ~= "\n" ~ line;
    }
    return tail > 0 && entries.length > tail ? entries[$ - tail .. $] : entries;
}

unittest
{
    const log = "noise before any entry\n[2026-12-21T10:00:00.000Z] PROMPT Do the thing\nand do it well\n\n[2026-12-21T10:00:01.5Z] TOOL\n[2026-12-21T10:00:02Z] THINKS hm\n";
    assert(parseLog(log, 300) == [LogEntry("2026-12-21T10:00:00.000Z", "PROMPT", "Do the thing\nand do it well"), LogEntry("2026-12-21T10:00:01.5Z", "TOOL", ""),
        LogEntry("2026-12-21T10:00:02Z", "THINKS", "hm")]);
    assert(parseLog(log, 1) == [LogEntry("2026-12-21T10:00:02Z", "THINKS", "hm")] && parseLog("", 5).length == 0);
}

/// What is stored of a session's moves, read leniently: a damaged value reads as none.
Json switchState(const Session x)
{
    if (x.switch_json.isNull) return Json.emptyObject;
    try
    {
        auto state = parseJsonString(x.switch_json.get);
        return state.type == Json.Type.object ? state : Json.emptyObject;
    }
    catch (Exception)
    {
        return Json.emptyObject;
    }
}

/// How a prompt is queued for someone.
struct Queue
{
    TicketId ticket; /// the ticket a new session works
    string position; /// the role a new session runs in; their first seat when empty
    ConversationId[] conversations; /// the chats the prompt's text came from
    Nullable!string effort; /// the effort a new session is given
    WakeCause[] wake;
}

/// A session as the shared list shows it.
struct SessionLine
{
    string id, staff; /// "S-12", "@handle"
    SessionStatus status;
    Nullable!string ticket_id; /// "T-12"
    long turns;
    double cost_usd;
    string updated_at;
    Nullable!string summary, error;
}

/// Counts of sessions by state, read from the database alone.
struct SessionCounts
{
    string source, sampled_at;
    long total, active;
    long[string] counts;
    string limits = "Session records only: not observed host capacity, in-memory running turns, runnable queue, account holds, process liveness or reasons for idle work. Counts include paused and retired staff; state can change between calls.";
}

/// What an agent paused between turns is told, before anything that waited for it.
enum PAUSE_OVER = "You were paused, and can carry on now. What follows waited for you meanwhile, so things may have changed since.";

final class Sessions
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    Session get(SessionId id)
    {
        auto s = db.one!Session("SELECT * FROM sessions WHERE id=?", id);
        return s.isNull ? fail("No such session: S-" ~ id.to!string) : s.get;
    }

    Nullable!Session active(StaffId staffId)
    {
        return db.one!Session("SELECT * FROM sessions WHERE staff_id=? AND status IN ('queued','running','idle') ORDER BY id DESC LIMIT 1", staffId);
    }

    /// A pause of every agent at once: who asked for it and when, and when the host confirmed it in effect.
    static struct Hold
    {
        string paused_at, paused_by;
        Nullable!string confirmed_at;
    }

    /// The pause of all agents, when there is one.
    Nullable!Hold hold()
    {
        return db.one!Hold("SELECT h.paused_at, s.handle AS paused_by, h.confirmed_at FROM host_hold h JOIN staff s ON s.id=h.paused_by WHERE h.singleton=1");
    }

    /**
     * A pause is over, for one agent or for all who are not paused still. Whatever waits for a session that did
     * not stop in the middle of a turn is given after word of the pause. One that did has been queued with that already.
     */
    void pauseOver(StaffId staff = StaffId.init)
    {
        import std.algorithm : canFind;

        // A session that never ran has nothing to be resumed to.
        foreach (s; db.list!Session("SELECT x.* FROM sessions x JOIN staff st ON st.id=x.staff_id WHERE x.status IN ('queued','idle') AND x.token IS NOT NULL
            AND st.status='active' AND (?=0 OR x.staff_id=?)", staff, staff))
        {
            if (parseWake(s.prompt_wake).canFind(WakeCause.pauseResume)) continue;
            const waiting = s.prompt.get("");
            if (waiting.length)
                db.run("UPDATE sessions SET prompt=?, prompt_wake=? WHERE id=?", PAUSE_OVER ~ "\n\n" ~ waiting, mergeWake([WakeCause.pauseResume], parseWake(s.prompt_wake)), s.id);
            // Notices become its prompt when they are delivered; `queue` puts the word before them.
            else if (company.events.peekNotices(s.staff_id).length)
                db.run("UPDATE sessions SET prompt_wake=? WHERE id=?", mergeWake([WakeCause.pauseResume]), s.id);
        }
    }

    /**
     * Pause or resume all agents at once. Paused, agents in a turn are asked to end it where they are, and are told
     * to carry on when resumed; nothing new is delivered or started; what waits goes out on resume. It survives a restart, and leaves agents paused one by one as
     * they are. For people and managers.
     */
    string holdAll(StaffId by, bool paused)
    {
        import headcount.company.events : Emit;

        return db.tx({
            const me = company.org.staff(by);
            if (!company.org.canManage(me)) fail("Only a human or a manager can pause or resume all agents.");
            auto held = hold();
            if (paused)
            {
                if (!held.isNull)
                    return held.get.confirmed_at.isNull ? "All agents are already pausing (by @" ~ held.get.paused_by ~ "); the host confirms once no message is mid-handoff."
                        : "All agents are already paused (by @" ~ held.get.paused_by ~ " at " ~ held.get.paused_at ~ ").";
                const running = db.get("SELECT COUNT(*) AS n FROM sessions WHERE status='running'")["n"].get!long;
                db.run("INSERT INTO host_hold (singleton, paused_at, paused_by, confirmed_at) VALUES (1, ?, ?, NULL)", now(), me.id);
                db.run("UPDATE sessions SET pause_now=? WHERE status='running' AND pause_now=0", cast(long) PauseAsk.ask);
                company.events.emit(Emit(type: "host.paused", entity: company.refer(me.id), actor: by,
                    summary: "@" ~ me.handle ~ " paused all agents. Those in a turn are asked to pause; nothing new is delivered until resumed."));
                return "Pausing all agents. " ~ (running ? running.to!string ~ " turn" ~ (running == 1 ? "" : "s") ~ " in progress asked to pause; nothing new is delivered or started until resumed."
                    : "Nothing new is delivered or started until resumed.")
                    ~ " The running host confirms it within a few seconds, once no message is mid-handoff (or on its first tick if it is not running now); the banner then shows it in effect.";
            }
            if (held.isNull) return "Agents are not globally paused.";
            db.run("DELETE FROM host_hold WHERE singleton=1");
            // Whoever was not asked yet need not be.
            db.run("UPDATE sessions SET pause_now=0 WHERE pause_now=?", cast(long) PauseAsk.ask);
            pauseOver();
            company.events.emit(Emit(type: "host.resumed", entity: company.refer(me.id), actor: by, summary: "@" ~ me.handle ~ " resumed all agents."));
            return "Resumed all agents. Waiting notices and queued sessions go out now; agents paused individually stay paused.";
        });
    }

    /// The host says a pause asked for is now in effect: no message is on its way to a runtime. True when this call confirmed it.
    bool confirmHold()
    {
        return db.run("UPDATE host_hold SET confirmed_at=? WHERE singleton=1 AND confirmed_at IS NULL", now()).changes > 0;
    }

    /// The folders a session may write to, and so read files of its own from: its home, and those its worker's open assigned tickets grant.
    string[] writableDirs(SessionId id)
    {
        import std.algorithm : canFind;
        import vibe.data.json : deserializeJson;

        const x = get(id);
        string[] dirs;
        if (x.home_dir.get("").length) dirs ~= x.home_dir.get;
        foreach (row; db.all("SELECT workdirs FROM tickets WHERE assignee_id=? AND status NOT IN ('done','cancelled')", x.staff_id))
            foreach (dir; deserializeJson!(string[])(row["workdirs"].get!string))
                if (!dirs.canFind(dir)) dirs ~= dir;
        return dirs;
    }

    /**
     * The real path of what a session names, when it lies in a folder the session may write to; null when it
     * does not. A relative path is taken from the session's home. The path is checked as written, before the
     * disk is touched, and again with every link in it followed.
     */
    string writablePath(SessionId id, string path)
    {
        import std.algorithm : any, map;
        import std.array : array;
        import std.path : absolutePath, buildNormalizedPath;
        import headcount.agent.profile : canonical;
        import headcount.company.vault : within;

        const granted = writableDirs(id).map!(d => d.absolutePath.buildNormalizedPath).array;
        const followed = granted.map!((d) { const real_ = canonical(d); return real_.length ? real_ : d; }).array;
        const asked = buildNormalizedPath(absolutePath(path, granted.length ? granted[0] : absolutePath(".")));
        if (!(granted ~ followed).any!(d => within(d, asked))) return null;
        const file = canonical(asked);
        return file.length && followed.any!(d => within(d, file)) ? file : null;
    }

    /// Who may read a session's record: a human, the agent itself, its managers, and the agent a live handover of it was given to.
    bool mayReadRecord(StaffId by, const Session x)
    {
        import std.algorithm : any;

        const me = company.org.staff(by), who = company.org.staff(x.staff_id);
        if (me.kind == StaffKind.human || me.id == who.id || company.org.managersOf(who).any!(m => m.id == me.id)) return true;
        const given = switchState(x)["live_handover"];
        if (given.type != Json.Type.object) return false;
        bool said(string key) => given[key].type == Json.Type.string && given[key].get!string.length > 0;
        return said("given_at") && !said("failure") && given["to"].type == Json.Type.int_ && given["to"].get!long == me.id.value;
    }

    /// The sessions a person's page lists: their last twelve, and every one kept as the history of an import.
    Session[] recent(StaffId staffId)
    {
        return db.list!Session("SELECT * FROM sessions WHERE staff_id=? AND (import_ancestor=1 OR id IN
            (SELECT id FROM sessions WHERE staff_id=? AND import_ancestor=0 ORDER BY id DESC LIMIT 12)) ORDER BY id DESC", staffId, staffId);
    }

    /// The effort a session runs at. One that has not run yet is shown at what its person's settings would give it.
    Effort effort(const Session x)
    {
        const person = company.org.staff(x.staff_id);
        auto role = x.position_id.isNull ? Nullable!Position.init : Nullable!Position(company.org.position(x.position_id.get));
        string provider = x.runtime.get(null);
        Nullable!string model = x.model;
        Nullable!Account account;
        if (provider !is null)
        {
            if (!x.account_id.isNull) account = company.accounts.get(x.account_id.get);
        }
        else
        {
            auto runtime = company.runtimes.resolve(person, role);
            provider = runtime.provider;
            model = runtime.model;
            account = runtime.account.isNull ? company.accounts.fallback() : runtime.account;
        }
        if (role.isNull)
        {
            auto seats = company.org.seatsOf(x.staff_id);
            if (seats.length) role = seats[0];
        }
        return company.runtimes.effort(person, role, account, model, provider, x.effort, switchState(x)["backend_default"].type == Json.Type.bool_);
    }

    /// The cache use of a session's last turn. Null when it has finished none.
    Nullable!CacheUse cacheUse(SessionId id)
    {
        static struct Turn
        {
            string at;
            Nullable!string runtime, model;
            Nullable!long tokens_in, cache_read, cache_write;
        }

        auto last = db.one!Turn("SELECT at, runtime, model, tokens_in, cache_read, cache_write FROM ledger WHERE session_id=? ORDER BY id DESC LIMIT 1", id);
        if (last.isNull) return Nullable!CacheUse.init;
        const t = last.get;
        const codex = t.runtime.get("") == "codex";
        CacheUse use = {at: t.at, runtime: codex ? "codex" : "claude", model: t.model, tokens_in: t.tokens_in, cache_read: t.cache_read, cache_write: t.cache_write};
        if (t.tokens_in.isNull) use.unreported ~= "tokens_in";
        if (t.cache_read.isNull) use.unreported ~= "cache_read";
        if (t.cache_write.isNull) use.unreported ~= "cache_write";
        if (!use.unreported.length)
        {
            const total = t.tokens_in.get + t.cache_read.get + t.cache_write.get;
            use.input_total = total;
            if (total > 0) use.share = cast(double) t.cache_read.get / total;
        }
        use.notes = [
            codex ? "Codex: every model request in the turn. A zero cache write may only mean Codex did not report one."
                : "Claude: every model request in the turn, including helper models (subagents, compaction).",
            "A zero cache read can mean a cold prefix, changed settings, a short prompt or missing telemetry; it does not mean caching is off.",
        ];
        return Nullable!CacheUse(use);
    }

    /// The last entries of what a session's turns wrote to its log. Empty when it has written none.
    LogEntry[] log(SessionId id, long tail = 300)
    {
        import std.file : exists, readText;
        import std.path : buildPath;

        if (db.context is null) return null;
        const path = buildPath(db.context.logsDir, "S-" ~ id.to!string ~ ".log");
        return path.exists ? parseLog(path.readText, tail) : null;
    }

    /// The size on disk of a session's record, compressed or not.
    long recordBytes(SessionId id)
    {
        return db.context is null ? 0 : cast(long) company.records.size(id.value);
    }

    SessionView view(const Session x)
    {
        Nullable!string accountName(Json id)
        {
            return id.type == Json.Type.int_ && id.get!long ? Nullable!string(company.accounts.get(AccountId(id.get!long)).name) : Nullable!string.init;
        }

        Nullable!SwitchTarget target(Json move)
        {
            if (move.type != Json.Type.object) return Nullable!SwitchTarget.init;
            return Nullable!SwitchTarget(SwitchTarget(move["model"].type == Json.Type.string ? Nullable!string(move["model"].get!string) : Nullable!string.init,
                accountName(move["account_id"])));
        }

        Nullable!string session(Json id) => id.type == Json.Type.int_ && id.get!long ? Nullable!string("S-" ~ id.get!long.to!string) : Nullable!string.init;

        SessionView v = {
            id: "S-" ~ x.id.to!string, status: x.status, turns: x.turns, cost_usd: round(x.cost_usd * 1000) / 1000, spend: company.spend.of(company.refer(x.id)),
            cache: cacheUse(x.id), resumable: x.sdk_session_id.get("").length == 0 ? "not_started" : x.status.among(SessionStatus.queued, SessionStatus.running, SessionStatus.idle)
                ? "resumable" : "ended",
            warmth: company.presence.warmth(x.id), model: x.model, runtime: x.runtime, effort: effort(x), summary: x.summary, error: x.error,
            interrupting: x.status == SessionStatus.running && !x.interrupt_by.isNull,
            imported: x.import_ancestor != 0 || (!x.import_source.isNull && x.import_source.get.length && !x.import_pending), record_bytes: recordBytes(x.id),
        };
        auto chosen = db.get("SELECT payload FROM events WHERE type='session.selected' AND entity_type='session' AND entity_id=? ORDER BY id DESC LIMIT 1", x.id);
        v.selection = chosen.type == Json.Type.object ? parseJsonString(chosen["payload"].get!string) : Json(null);
        if (!x.ticket_id.isNull)
        {
            const t = company.tickets.get(x.ticket_id.get);
            v.ticket = "T-" ~ t.id.to!string;
            v.ticket_label = shortLabel(t.title, t.label);
        }
        if (!x.account_id.isNull) v.account = company.accounts.get(x.account_id.get).name;
        const state = switchState(x);
        v.model_moved = modelMove(x);
        v.provider_stop = providerStop(x);
        v.switching = Switching(target(state["pending"]), target(state["handover"]), session(state["from_session"]), session(state["to_session"]));
        return v;
    }

    /**
     * Queue a prompt for an agent. Someone with a live session gets it as that session's next turn, after
     * anything already waiting. Otherwise a new session is queued on the account and model selected for them
     * in their role, and the selection is recorded as an event. Returns the session.
     */
    SessionId queue(StaffId staffId, string prompt, Queue opts = Queue.init)
    {
        import std.algorithm : canFind;
        import vibe.data.json : deserializeJson, serializeToJsonString;

        return db.tx({
            const s = company.org.staff(staffId);
            if (s.kind != StaffKind.agent) fail("@" ~ s.handle ~ " is a human; message them in a conversation instead.");
            if (s.status == StaffStatus.retired) fail("@" ~ s.handle ~ " is retired and cannot queue a session.");
            const live = active(staffId);
            if (!live.isNull)
            {
                // A running session keeps running: the prompt waits on it and becomes its next turn.
                const x = live.get;
                const waiting = x.prompt.get("").length > 0;
                // Paused while it was idle: this is the first it is given since.
                const resumed = !waiting && x.status == SessionStatus.idle && parseWake(x.prompt_wake).canFind(WakeCause.pauseResume);
                ConversationId[] chats;
                try chats = deserializeJson!(long[])(parseJsonString(x.prompt_convs.length ? x.prompt_convs : "[]")).map!(id => ConversationId(id)).array;
                catch (Exception)
                {
                }
                foreach (chat; opts.conversations)
                    if (!chats.canFind(chat)) chats ~= chat;
                db.run("UPDATE sessions SET status=CASE WHEN status='running' THEN 'running' ELSE 'queued' END, prompt=?, prompt_convs=?, prompt_wake=?, updated_at=? WHERE id=?",
                    waiting ? x.prompt.get ~ "\n\n" ~ prompt : resumed ? PAUSE_OVER ~ "\n\n" ~ prompt : prompt, serializeToJsonString(chats.map!(c => c.value).array),
                    mergeWake(waiting || resumed ? parseWake(x.prompt_wake) : null, opts.wake.length ? opts.wake : [WakeCause.other]), now(), x.id);
                return x.id;
            }

            Nullable!Position role;
            if (opts.position.length) role = company.org.position(opts.position);
            else
            {
                auto seats = company.org.seatsOf(staffId);
                if (seats.length) role = seats[0];
            }
            const selection = company.runtimes.selectFor(s, role);
            ConversationId[] chats;
            foreach (chat; opts.conversations)
                if (!chats.canFind(chat)) chats ~= chat;
            // The session keeps the role's folders as they are now: one added later is not granted to it.
            const folders = role.isNull ? null : company.roles.folders(role.get.id).map!(f => f.id).array;
            const id = SessionId(db.insert("INSERT INTO sessions (staff_id,position_id,status,prompt,prompt_convs,prompt_wake,ticket_id,role_workdir_ids,created_at,updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?)", staffId, role.isNull ? Nullable!PositionId.init : Nullable!PositionId(role.get.id), "queued", prompt,
                serializeToJsonString(chats.map!(c => c.value).array), mergeWake([WakeCause.start], opts.wake), opts.ticket ? Nullable!TicketId(opts.ticket) : Nullable!TicketId.init,
                serializeToJsonString(folders), now(), now()));
            // A queued session supersedes an earlier failure to start.
            if (!s.start_error.isNull) db.run("UPDATE staff SET start_error=NULL, start_error_at=NULL WHERE id=?", staffId);

            if (!selection.isNull && !selection.get.choice.isNull)
            {
                const chosen = selection.get.choice.get;
                const runtime = company.accounts.runtimeOf(Nullable!Account(cast(Account) chosen.account));
                db.run("UPDATE sessions SET account_id=?, model=?, runtime=? WHERE id=?", chosen.account.id, chosen.model, runtime, id);
                if (chosen.model.isNull || selection.get.explicit)
                {
                    auto state = Json.emptyObject;
                    if (chosen.model.isNull) state["backend_default"] = true;
                    if (selection.get.explicit) state["explicit"] = true;
                    db.run("UPDATE sessions SET switch_json=? WHERE id=?", state.toString, id);
                }
                selected(id, staffId, selection.get, runtime);
            }
            if (!opts.effort.isNull)
            {
                const queued = get(id);
                string provider = queued.runtime.get(null);
                Nullable!string model = queued.model;
                Nullable!Account account;
                if (provider !is null)
                {
                    if (!queued.account_id.isNull) account = company.accounts.get(queued.account_id.get);
                }
                else
                {
                    auto runtime = company.runtimes.resolve(s, role);
                    provider = runtime.provider;
                    model = runtime.model;
                    account = runtime.account.isNull ? company.accounts.fallback() : runtime.account;
                }
                company.runtimes.checkEffort(account, model, opts.effort, provider, switchState(queued)["backend_default"].type == Json.Type.bool_);
                db.run("UPDATE sessions SET effort=? WHERE id=?", opts.effort.get, id);
            }
            return id;
        });
    }

    /**
     * End a session. A temporary worker leaves with its session. A session closed because a manager retired
     * its worker says so instead, and the retirement is the manager's to finish.
     */
    void close(SessionId id, string summary = null, StaffId retiredBy = StaffId.init)
    {
        import headcount.company.events : Emit;

        const x = get(id);
        const me = company.org.staff(x.staff_id);
        if (summary.length) db.run("UPDATE sessions SET summary=? WHERE id=?", summary, id);
        db.run("UPDATE sessions SET status='done', ended_at=? WHERE id=?", now(), id);
        auto managers = company.org.managersOf(me).map!(m => m.id).array;
        const name = "S-" ~ id.to!string;
        company.events.emit(Emit(type: "session.ended", entity: company.refer(id), actor: retiredBy ? retiredBy : me.id, notify: managers, lazyForManagers: !retiredBy,
            summary: retiredBy ? "Closed " ~ name ~ " for @" ~ me.handle ~ "'s administrative retirement."
                : "@" ~ me.handle ~ " finished " ~ name ~ (x.ticket_id.isNull ? "" : " (T-" ~ x.ticket_id.get.to!string ~ ")") ~ ": "
                    ~ (summary.length ? summary : x.summary.get("(no summary)"))));
        const seats = company.org.seatsOf(me.id);
        // Unless the session handed over to another of its own.
        if (!retiredBy && managers.length && seats.length && seats.all!(p => p.kind == PositionKind.worker) && active(me.id).isNull) company.org.retire(me.id);
    }

    /**
     * The idle sessions of temporary workers that have gone without work for `idle` and are to be ended: an
     * agent with a manager whose seats are all in worker pools. Never one who is paused, who waits on someone
     * (a ticket in review or blocked or behind another, or an open request), or who has a notice of work
     * still to be delivered, nor one stopped by its provider's safeguards. Notices that are only for awareness hold no session back.
     */
    Session[] sweepable(Duration idle, SysTime at = Clock.currTime(UTC()))
    {
        import headcount.db : timestamp;
        import headcount.company.events : BROADCAST_TYPE;
        import headcount.notices : awarenessNoticeSql, QUIET_TYPES;

        return db.list!Session("SELECT x.* FROM sessions x JOIN staff s ON s.id=x.staff_id
            WHERE x.status='idle' AND x.updated_at<? AND s.kind='agent' AND s.status='active' AND s.manager_id IS NOT NULL
              AND EXISTS (SELECT 1 FROM seats st JOIN positions p ON p.id=st.position_id WHERE st.staff_id=s.id AND (st.until IS NULL OR st.until>?))
              AND NOT EXISTS (SELECT 1 FROM seats st JOIN positions p ON p.id=st.position_id WHERE st.staff_id=s.id AND (st.until IS NULL OR st.until>?) AND p.kind<>'worker')
              AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.assignee_id=s.id AND t.status NOT IN ('done','cancelled')
                              AND (t.status IN ('review','blocked') OR " ~ UNFINISHED_DEPENDENCY ~ "))
              AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.asker_id=s.id AND r.status='open')
              AND NOT EXISTS (SELECT 1 FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=s.id AND n.delivered_at IS NULL
                              AND NOT " ~ awarenessNoticeSql(QUIET_TYPES ~ BROADCAST_TYPE) ~ ")
            ORDER BY x.id", (at - idle).timestamp, at.timestamp, at.timestamp).filter!(x => providerStop(x).isNull).array;
    }

    /// Whether a live session is at rest: idle, with no prompt, stop, move or handover waiting on it.
    bool quiescent(const Session x)
    {
        static bool holds(Json part) => part.type != Json.Type.undefined && part.type != Json.Type.null_ && !(part.type == Json.Type.bool_ && !part.get!bool)
            && !(part.type == Json.Type.string && !part.get!string.length);

        const change = switchState(x);
        const handing = change["live_handover"];
        return x.status == SessionStatus.idle && x.prompt.isNull && x.active_prompt.isNull && x.prompt_convs == "[]" && !x.end_requested && !x.pause_now && !holds(change["pending"])
            && !holds(change["handover"]) && !holds(change["seed"]) && !(holds(handing) && !holds(handing["failure"]) && !holds(handing["completed_at"]));
    }

    /// Ask for a session to be closed when its turn ends, with what it leaves for its manager.
    void endAfterTurn(SessionId id, string summary)
    {
        db.run("UPDATE sessions SET end_requested=1, summary=?, updated_at=? WHERE id=?", summary, now(), id);
    }

    // Record what a new session runs on and why.
    package void selected(SessionId id, StaffId staffId, const Selection selection, string runtime)
    {
        import headcount.company.events : Emit;
        import headcount.wire : toWire;

        const c = selection.choice.get;
        auto payload = Json(["account": Json(c.account.name), "account_id": toWire(c.account.id), "model": toWire(c.model), "runtime": Json(runtime), "reason": Json(selection.reason),
            "quota": Json(cast(string) c.quota), "used_pct": toWire(c.used_pct), "resets_at": toWire(c.resets_at), "pace": toWire(c.pace), "score": toWire(c.score),
            "weekly": toWire(c.weekly), "checked_at": toWire(c.checked_at), "compatibility": Json(cast(string) c.compatibility), "excluded": toWire(selection.excluded),
            "considered": toWire(selection.considered)]);
        if (selection.explicit) payload["explicit"] = true;
        company.events.emit(Emit(type: "session.selected", entity: company.refer(id), actor: staffId, payload: payload,
            summary: "S-" ~ id.to!string ~ ": " ~ (selection.explicit ? "uses" : "selected") ~ " " ~ c.model.get("the provider default") ~ " on " ~ c.account.name ~ ". " ~ selection.reason));
    }

    /// Sessions, newest first: a page of at most `limit`, below `before` when it is given.
    SessionLine[] list(bool activeOnly = false, long limit = 30, SessionId before = SessionId.init)
    {
        import headcount.db : P;

        if (limit < 1 || limit > 200) fail("Session limit must be an integer from 1 to 200.");
        string[] where;
        P[] params;
        if (activeOnly) where ~= "x.status IN ('queued','running','idle')";
        if (before)
        {
            where ~= "x.id < ?";
            params ~= P(before);
        }
        params ~= P(limit);
        return db.list!SessionLine("SELECT 'S-'||x.id AS id, '@'||s.handle AS staff, x.status, CASE WHEN x.ticket_id IS NULL THEN NULL ELSE 'T-'||x.ticket_id END AS ticket_id,
            x.turns, round(x.cost_usd,3) AS cost_usd, x.updated_at, x.summary, x.error FROM sessions x JOIN staff s ON s.id=x.staff_id"
            ~ (where.length ? " WHERE " ~ where.join(" AND ") : "") ~ " ORDER BY x.id DESC LIMIT ?", params);
    }

    /// How many sessions are in each state, over every session there is.
    SessionCounts summary()
    {
        SessionCounts c = {source: "durable_database", sampled_at: now(), counts: ["queued": 0, "running": 0, "idle": 0, "done": 0, "failed": 0]};
        foreach (row; db.all("SELECT status, COUNT(*) n FROM sessions GROUP BY status"))
        {
            c.counts[row["status"].get!string] = row["n"].get!long;
            c.total += row["n"].get!long;
        }
        c.active = c.counts["queued"] + c.counts["running"] + c.counts["idle"];
        return c;
    }
}

unittest
{
    import core.time : hours;
    import std.algorithm : canFind, startsWith;
    import std.datetime.systime : Clock;
    import std.datetime.timezone : UTC;
    import std.exception : collectExceptionMsg;

    import headcount.agent : AccountKind, Model, UsageReading, UsageWindow, WEEK_MS;
    import headcount.company : testCompany, testPosition;
    import headcount.company.accounts : AccountSpec;
    import headcount.company.org : Hire;
    import headcount.company.roles : DefineRole;
    import headcount.company.runtimes : RoleAccountUnavailable;
    import headcount.db : timestamp;

    auto company = testCompany();
    scope (exit) company.close();
    company.accounts.hostAccount = "";
    const at = Clock.currTime(UTC());
    enum MODEL = "gpt-6.1-sol", OPUS = "claude-opus-5-5";

    // Three accounts with fresh readings: the first Codex account is the least used.
    AccountId account(string name, string provider, double used)
    {
        AccountSpec spec = {name: name, provider: provider, kind: AccountKind.profile, value: "C:/profiles/" ~ name};
        const id = company.accounts.define(spec).id;
        UsageReading u;
        u.ok = true;
        u.checked_at = at.timestamp;
        u.models = [Model(provider == "codex" ? MODEL : OPUS)];
        u.windows = [UsageWindow(Nullable!string(provider == "codex" ? "codex:codex:secondary:10080" : "claude:seven_day"), Nullable!long(WEEK_MS), "Weekly", Nullable!double(used),
            Nullable!string((at + 1.hours).timestamp))];
        company.accounts.setUsage(id, u);
        return id;
    }

    const a = account("a", "codex", 20), b = account("b", "codex", 60);
    account("c", "claude", 40);
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "worker", "Worker", PositionId.init, "worker");
    DefineRole offers = {slug: "worker", worker_models: [MODEL, OPUS]};
    company.roles.define(offers);
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "worker")).id;

    // A first prompt queues a session on the selected account, and the selection is recorded.
    const first = company.sessions.queue(ada, "Work", Queue(ticket: TicketId.init));
    auto x = company.sessions.get(first);
    assert(x.status == SessionStatus.queued && x.account_id.get == a && x.runtime.get == "codex" && x.model.get == MODEL && x.prompt.get == "Work" && x.prompt_wake == `["start"]`);
    assert(company.org.staff(ada).account_id.isNull && company.org.staff(ada).model.isNull);
    auto events = company.db.all("SELECT summary, payload FROM events WHERE type='session.selected' AND entity_id=?", first);
    const payload = parseJsonString(events[0]["payload"].get!string);
    assert(events.length == 1 && payload["model"] == MODEL && payload["account"] == "a" && payload["runtime"] == "codex" && payload["weekly"].length == 1
        && payload["reason"].get!string.startsWith("Weekly cycle pace ") && payload["explicit"].type == Json.Type.undefined);
    assert(events[0]["summary"].get!string.startsWith("S-1: selected " ~ MODEL ~ " on a. Weekly cycle pace "));

    // More prompts join the live session, which keeps what it runs on even when the role's offers change.
    DefineRole changed = {slug: "worker", worker_models: [OPUS]};
    company.roles.define(changed);
    assert(company.sessions.queue(ada, "More", Queue(wake: [WakeCause.notice], conversations: [ConversationId(4), ConversationId(4)])) == first);
    x = company.sessions.get(first);
    assert(x.prompt.get == "Work\n\nMore" && x.prompt_wake == `["start","notice"]` && x.prompt_convs == "[4]" && x.model.get == MODEL);
    company.db.run("UPDATE sessions SET status='running', prompt=NULL WHERE id=?", first);
    assert(company.sessions.queue(ada, "Again") == first);
    x = company.sessions.get(first);
    assert(x.status == SessionStatus.running && x.prompt.get == "Again" && x.prompt_wake == `["other"]`);

    // A person is not queued; a retired agent is not either.
    assert(collectExceptionMsg(company.sessions.queue(manu, "x")) == "@manu is a human; message them in a conversation instead.");

    // Someone's own account and model are used as chosen, outside the role's list.
    const bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent, position: "worker", account: "b", model: MODEL)).id;
    const own = company.sessions.get(company.sessions.queue(bob, "Work"));
    assert(own.account_id.get == b && own.model.get == MODEL && switchState(own)["explicit"] == true);
    assert(company.db.get("SELECT summary FROM events WHERE type='session.selected' AND entity_id=?", own.id)["summary"].get!string.startsWith("S-2: uses " ~ MODEL ~ " on b. Account and model chosen for @bob"));

    // A role that offers nothing any account runs starts nobody, and says why.
    testPosition(company, "idle", "Idle", PositionId.init, "worker");
    DefineRole nothing = {slug: "idle", worker_models: ["gpt-unlisted"]};
    company.roles.define(nothing);
    const cy = company.org.hire(Hire(handle: "cy", kind: StaffKind.agent, position: "idle")).id;
    string refused;
    try company.sessions.queue(cy, "Work");
    catch (RoleAccountUnavailable e) refused = e.msg;
    assert(refused.startsWith("No eligible account/model pair for idle: ") && refused.canFind("reported model list excludes this model"));
    assert(company.sessions.active(cy).isNull);
}

unittest
{
    import std.exception : collectExceptionMsg;
    import headcount.company : testCompany, testPosition;
    import headcount.company.org : Hire;

    // All agents are paused and resumed together by a person or a manager; the host confirms the pause once.
    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    auto sessions = company.sessions;
    assert(collectExceptionMsg(sessions.holdAll(ada, true)) == "Only a human or a manager can pause or resume all agents.");
    assert(sessions.holdAll(manu, false) == "Agents are not globally paused." && sessions.hold().isNull && !sessions.confirmHold());
    company.db.run("INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,'running',?,?)", ada, now(), now());
    assert(sessions.holdAll(manu, true) == "Pausing all agents. 1 turn in progress asked to pause; nothing new is delivered or started until resumed. The running host confirms it within "
        ~ "a few seconds, once no message is mid-handoff (or on its first tick if it is not running now); the banner then shows it in effect.");
    assert(sessions.holdAll(manu, true) == "All agents are already pausing (by @manu); the host confirms once no message is mid-handoff.");
    assert(sessions.confirmHold() && !sessions.confirmHold() && sessions.hold().get.paused_by == "manu");
    assert(sessions.holdAll(manu, true) == "All agents are already paused (by @manu at " ~ sessions.hold().get.paused_at ~ ").");
    assert(sessions.holdAll(manu, false) == "Resumed all agents. Waiting notices and queued sessions go out now; agents paused individually stay paused." && sessions.hold().isNull);
}

unittest
{
    import std.algorithm : canFind, startsWith;
    import headcount.company : testCompany, testPosition;
    import headcount.company.events : Emit;
    import headcount.company.org : Hire;

    // An agent paused between turns is told so before anything that waited for it, once.
    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    auto sessions = company.sessions;
    Session x() => sessions.active(ada).get;
    void pause(bool on) { company.org.setPaused(manu, "ada", on); }

    // One that never ran is given its first prompt as it is.
    company.db.run("INSERT INTO sessions (staff_id,status,prompt,created_at,updated_at) VALUES (?,'queued','Begin.',?,?)", ada, now(), now());
    pause(true);
    pause(false);
    assert(x.prompt.get == "Begin.");

    company.db.run("UPDATE sessions SET token='t'");
    pause(true);
    pause(false);
    assert(x.prompt.get == PAUSE_OVER ~ "\n\nBegin." && parseWake(x.prompt_wake).canFind(WakeCause.pauseResume));
    sessions.holdAll(manu, true);
    sessions.holdAll(manu, false);
    assert(x.prompt.get == PAUSE_OVER ~ "\n\nBegin.");

    // Idle with nothing waiting, it is left alone; what waits for it is what wakes it.
    company.db.run("UPDATE sessions SET status='idle', prompt=NULL, prompt_wake='[]'");
    company.db.run("UPDATE notices SET delivered_at=?", now());
    pause(true);
    pause(false);
    assert(x.status == SessionStatus.idle && x.prompt.isNull && x.prompt_wake == "[]");
    pause(true);
    company.events.emit(Emit(type: "worker.note", entity: company.refer(ada), actor: manu, summary: "Look here.", notify: [ada], explicitOnly: true));
    pause(false);
    assert(x.status == SessionStatus.idle && x.prompt.isNull);
    sessions.queue(ada, "Look here.");
    assert(x.status == SessionStatus.queued && x.prompt.get == PAUSE_OVER ~ "\n\nLook here.");
    sessions.queue(ada, "And here.");
    assert(x.prompt.get == PAUSE_OVER ~ "\n\nLook here.\n\nAnd here.");

    // Paused one by one, it stays paused when all are resumed.
    company.db.run("UPDATE sessions SET prompt='Wait.', prompt_wake='[]'");
    pause(true);
    sessions.holdAll(manu, true);
    sessions.holdAll(manu, false);
    assert(x.prompt.get == "Wait.");
}

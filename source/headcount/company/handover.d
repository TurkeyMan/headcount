/**
 * Handing work over: from a session to a fresh session of the same agent, or from one agent to another who is
 * at work now.
 *
 * To itself, an agent writes a brief and a new session starts from it on the model and account asked for; the
 * old one closes. It is the cheap way to change runtime or shed a long context. An agent whose account has no
 * quota left cannot write, so the host writes the brief from what it knows. To another agent, the brief goes as
 * a notice into their running session; the host moves the work once they have received it.
 */
module headcount.company.handover;

import std.algorithm : any, canFind, filter, map;
import std.array : array, join, replace;
import std.conv : to;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.agent : Account, agentBackend, agentBackends, mergeWake, parseWake, Turnlet, WakeCause;
import headcount.agent.selection : Selection;
import headcount.db : DB, found, now;
import headcount.company : Company;
import headcount.company.control : Execution;
import headcount.company.events : Emit;
import headcount.company.runtimes : RoleAccountUnavailable;
import headcount.company.sessions : Queue, switchState;
import headcount.company.types;

/// What an agent is asked for when handing over to itself.
enum HANDOVER_ASK = "Write a brief for your successor and give it with handover_give, then stop. Your successor is you, starting fresh: it knows the harness, the org and your role, "
    ~ "but nothing of this session. Cover: where the work stands; decisions made and why; what you tried that failed; the next steps, in order; the files, tickets, chats and articles "
    ~ "involved; promises you made to people and anything you are waiting on. Be specific (paths, ids, names); leave out what the ticket and its chats already say plainly. "
    ~ "Do not end your session yourself: handover_give does that.";

/// How a successor's first prompt opens when the company has no startup guidance; "S-0" stands for the session it takes over from.
enum HANDOVER_INTRO = "[Handover] You are taking over from your own previous session (S-0), which handed over to you with the brief below. Its full record can be read with "
    ~ "record_read (session S-0) when you need detail the brief leaves out; page it rather than reading it all. Carry on from where it stands.";

/// What an agent is asked for when handing over to another.
enum LIVE_HANDOVER_ASK = "Write a brief for the agent taking over your work and give it with handover_give, then stop and end your turn. They are already at work on their own tasks "
    ~ "and know the harness and the org, but nothing of this session. Cover: where each of your tickets and reviews stands; decisions made and why; what you tried that failed; "
    ~ "the next steps, in order; the files, branches, worktrees, chats and articles involved; promises you made to people and anything you are waiting on. Be specific (paths, ids, "
    ~ "names). Your tickets and review checks move to them, and this session closes, once they have received the brief. Until then keep everything as it is and start nothing new.";

/// What a session is told when a turn the account's limit cut off may be resumed.
enum LIMIT_RESUME = "Your last turn was cut off when the account reached its usage limit, possibly part-way through. The limit has reset. Check where your ticket and conversations stand, "
    ~ "then carry on with what you were doing.";

private enum TOO_SHORT = "The brief is too short to work from. Cover where things stand, decisions and why, next steps, and the files and chats involved.";

/// Where a brief went.
struct Given
{
    SessionId from, to;
    string target; /// "@handle" of the agent it went to, when to another
}

/// Why an account can take no more work for now.
struct Exhausted
{
    string reason, until;
}

final class Handovers
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    private StaffId[] managersBut(const Staff who, StaffId by) => company.org.managersOf(who).map!(m => m.id).filter!(id => id != by).array;

    private static bool live(const Session s) => s.status == SessionStatus.queued || s.status == SessionStatus.running || s.status == SessionStatus.idle;

    // The model a session's quota is counted against: its own, else the host's where the backend takes one from the host.
    private Nullable!string quotaModel(string provider, Nullable!string model, bool backendDefault)
    {
        if (!model.isNull || backendDefault || !agentBackend(provider).hostDefault) return model;
        if (auto host = provider in company.runtimes.hostModels) return Nullable!string(*host);
        return model;
    }

    // ── to a fresh session of the same agent ──

    /**
     * Ask a session to hand over to a fresh one. Its agent is asked to write the brief and give it with
     * handover_give; the new session starts from it on the target named, the same model and account when none
     * is. An agent whose account is out of quota cannot write one, so the host hands over at once with its own.
     */
    string request(StaffId by, string reference, Nullable!string model, Nullable!string account, Nullable!string effort = Nullable!string.init, string note = null)
    {
        import std.datetime.systime : Clock;
        import std.datetime.timezone : UTC;
        import headcount.agent.selection : knownExhaustion;

        return db.tx({
            const s = company.control.named(reference);
            const name = "S-" ~ s.id.to!string;
            company.control.mayDirect(by, s);
            if (!live(s)) fail(name ~ " is " ~ cast(string) s.status ~ "; only a live session can hand over.");
            const t = company.control.target(model, account);
            const me = company.org.staff(by), who = company.org.staff(s.staff_id);
            const to = company.control.resolve(s, t.modelNamed, t.model, t.account.isNull ? Nullable!AccountId.init : Nullable!AccountId(t.account.get.id));
            company.runtimes.checkEffort(to.account, to.model, effort, to.provider, t.modelNamed && t.model.isNull);
            auto state = switchState(s);
            if (state["handover"].type == Json.Type.object && state["handover"]["ask"].type == Json.Type.string)
                company.control.withdrawAsk(s.id, state["handover"]["ask"].get!string);
            const ask = "[Handover requested by @" ~ me.handle ~ "] Hand your work over to a fresh session of yourself on " ~ t.described ~ ". " ~ (note.length ? "Note: " ~ note ~ "\n" : "")
                ~ HANDOVER_ASK;
            auto asked = t.stored();
            if (!t.modelNamed) asked.remove("model");
            asked["effort"] = effort.isNull ? Json(null) : Json(effort.get);
            asked["by"] = by.value;
            if (note.length) asked["note"] = note;
            if (who.id != by) asked["ask"] = ask;
            state["handover"] = asked;
            company.control.store(s.id, state);

            const source = company.control.execution(s);
            if (!source.account.isNull && s.status != SessionStatus.running && (to.account.isNull || to.account.get.id != source.account.get.id))
            {
                const from = source.account.get;
                const counted = quotaModel(source.provider, source.model, state["backend_default"].type == Json.Type.bool_ && state["backend_default"].get!bool);
                Nullable!Exhausted out_;
                auto hold = company.accounts.pause(from, counted.get(null));
                if (!hold.isNull) out_ = Exhausted(hold.get.reason, hold.get.until);
                else
                {
                    auto window = knownExhaustion(from, counted.get(null), Clock.currTime(UTC()));
                    if (!window.isNull) out_ = Exhausted(window.get.key.get("unknown window") ~ " used up", window.get.resets_at.get(null));
                }
                if (!out_.isNull)
                {
                    string described;
                    const next = exhausted(company.sessions.get(s.id), from, out_.get, described);
                    return name ~ "'s account " ~ from.name ~ " is out of quota, so @" ~ who.handle ~ " cannot write a brief. Handed over to S-" ~ next.to!string ~ " on " ~ described
                        ~ " with a host-written one.";
                }
            }
            if (who.id != by) company.sessions.queue(who.id, ask, Queue(wake: [WakeCause.handover]));
            company.events.emit(Emit(type: "session.handover_requested", entity: company.refer(s.id), actor: by, notify: managersBut(who, by),
                summary: "@" ~ me.handle ~ " asked @" ~ who.handle ~ " (" ~ name ~ ") to hand over to " ~ t.described));
            return who.id == by ? "Write your brief and call handover_give. " ~ HANDOVER_ASK
                : "Asked @" ~ who.handle ~ " to hand over " ~ name ~ " to " ~ t.described ~ ". A new session starts when they give their brief.";
        });
    }

    /// What became of queued work whose account ran out.
    static struct Migration
    {
        enum Outcome { skip, wait, swap, handover }

        Outcome outcome;
        string to; /// where it goes, in words
        SessionId session; /// the session that carries on
        string reason; /// why it waits
    }

    private static bool has(Json part) => part.type != Json.Type.undefined && part.type != Json.Type.null_;

    /**
     * Queued work whose account ran out follows its role's setting. The host asks at dispatch, and only of a
     * queued session it is not running, so no turn is ever cut. The work waits on its account when the role
     * moves nothing, when the person set their own account, when account and model were chosen by someone, or
     * when a switch or handover was already asked for. Otherwise the role's ordinary choice is made without the
     * exhausted account, and with nothing eligible the work waits. A swap is applied when the next turn starts.
     * A handover starts a fresh session of the same agent from a brief the host writes and closes this one in
     * the same transaction, so that the two can never both run. A handover someone asked for goes ahead the
     * same way, whatever the role says.
     */
    Migration migrate(SessionId id, AccountId account, Exhausted why)
    {
        alias Outcome = Migration.Outcome;
        return db.tx({
            const s = company.sessions.get(id);
            if (s.status != SessionStatus.queued || s.end_requested || s.account_id.get(AccountId.init) != account) return Migration(Outcome.skip);
            auto state = switchState(s);
            const from = company.accounts.get(account);
            const asked = state["handover"];
            if (has(asked) && !has(asked["failure"]) && asked["account_id"].type == Json.Type.int_ && asked["account_id"].get!long != account.value)
            {
                string described;
                const next = exhausted(s, from, why, described);
                return Migration(Outcome.handover, described, next);
            }
            Nullable!Position role;
            if (!s.position_id.isNull) role = company.org.position(s.position_id.get);
            else
            {
                auto seats = company.org.seatsOf(s.staff_id);
                if (seats.length) role = seats[0];
            }
            if (role.isNull || role.get.exhaustion_migration.isNull || role.get.exhaustion_migration.get == ExhaustionMigration.off) return Migration(Outcome.skip);
            const swap = role.get.exhaustion_migration.get == ExhaustionMigration.swap;
            const me = company.org.staff(s.staff_id);
            if (has(state["pending"]) || has(asked) || has(state["live_handover"]) || has(state["to_session"])) return Migration(Outcome.skip);
            if (has(state["explicit"]) && state["explicit"].get!bool) return Migration(Outcome.wait, reason: "its account and model are pinned");
            if (!me.account_id.isNull) return Migration(Outcome.wait, reason: "the agent's own account setting is kept");
            Nullable!Selection selection;
            try selection = company.runtimes.selectFor(me, role, from.id);
            catch (RoleAccountUnavailable e) return Migration(Outcome.wait, reason: e.msg);
            if (selection.isNull || selection.get.choice.isNull)
            {
                const passed = selection.isNull ? null
                    : selection.get.excluded.map!(x => x.account ~ (x.model.get("").length ? " " ~ x.model.get : "") ~ ": " ~ x.reason).join("; ");
                return Migration(Outcome.wait, reason: "no eligible alternative (" ~ (passed.length ? passed : "the role lists none") ~ ")");
            }
            const choice = selection.get.choice.get;
            const to = choice.model.get("its default model") ~ " on " ~ choice.account.name;
            Execution target;
            try target = company.control.resolve(s, true, choice.model, Nullable!AccountId(choice.account.id));
            catch (HeadcountError e) return Migration(Outcome.wait, reason: to ~ " was refused: " ~ e.msg);
            if (swap)
                if (const refused = company.control.swapRefusal(s, target)) return Migration(Outcome.wait, reason: to ~ " cannot take this session in place: " ~ refused);
            auto move = Json(["model": choice.model.isNull ? Json(null) : Json(choice.model.get), "account_id": Json(choice.account.id.value), "effort": Json(null), "by": Json(null)]);
            SessionId next = s.id;
            if (swap)
            {
                move["at"] = now();
                move["auto"] = Json(["reason": Json(why.reason), "from": Json(from.name)]);
                state["pending"] = move;
                company.control.store(s.id, state);
            }
            else
            {
                state["handover"] = move;
                company.control.store(s.id, state);
                next = give(s.id, exhaustionBrief(company.sessions.get(s.id), from, why, to), true).to;
            }
            company.sessions.selected(next, me.id, selection.get, company.accounts.runtimeOf(Nullable!Account(cast(Account) choice.account)));
            company.events.emit(Emit(type: "session.migrated", entity: company.refer(s.id), notify: company.org.managersOf(me).map!(m => m.id).array,
                summary: "@" ~ me.handle ~ "'s account " ~ from.name ~ " ran out (" ~ why.reason ~ "). " ~ (swap ? "S-" ~ s.id.to!string ~ " moves to " ~ to ~ " at its next turn, keeping its history."
                    : "S-" ~ s.id.to!string ~ " handed over to S-" ~ next.to!string ~ " on " ~ to ~ " with a host-written brief."),
                payload: Json(["mode": Json(swap ? "swap" : "handover"), "from_account": Json(from.name), "to_account": Json(choice.account.name),
                    "model": choice.model.isNull ? Json(null) : Json(choice.model.get), "from_session": Json(s.id.value), "to_session": Json(next.value),
                    "reason": Json(why.reason), "until": why.until.length ? Json(why.until) : Json(null)])));
            return Migration(swap ? Outcome.swap : Outcome.handover, to, next);
        });
    }

    /// The account and model a session's next turn would use, a switch waiting on it included.
    Execution dispatchTarget(const Session s)
    {
        auto waiting = waitingTarget(s);
        if (!waiting.isNull) return waiting.get;
        auto source = company.control.execution(s);
        if (source.account.isNull) source.account = company.accounts.fallback();
        source.model = quotaModel(source.provider, source.model, ownDefault(switchState(s)));
        return source;
    }

    private static bool ownDefault(const Json state) => has(state["backend_default"]) && state["backend_default"].get!bool;

    /**
     * The account and model a switch that waits on a session would give its next turn. Null when none waits, and
     * for a target that cannot be resolved: that is reported when the turn starts and the switch is applied.
     */
    Nullable!Execution waitingTarget(const Session s)
    {
        const state = switchState(s);
        const pending = state["pending"];
        if (!has(pending)) return Nullable!Execution.init;
        try
        {
            const named = pending["model"].type != Json.Type.undefined;
            auto to = company.control.resolve(s, named, pending["model"].type == Json.Type.string ? Nullable!string(pending["model"].get!string) : Nullable!string.init,
                pending["account_id"].type == Json.Type.int_ ? Nullable!AccountId(AccountId(pending["account_id"].get!long)) : Nullable!AccountId.init);
            const same = !to.account.isNull && !s.account_id.isNull && to.account.get.id == s.account_id.get;
            to.model = quotaModel(to.provider, to.model, (named && pending["model"].type == Json.Type.null_) || (!named && same && ownDefault(state)));
            return Nullable!Execution(to);
        }
        catch (HeadcountError) return Nullable!Execution.init;
    }

    /// Carry out a handover that was asked for when the session cannot write its brief, its account having no quota left. Returns the new session.
    SessionId exhausted(const Session s, const Account from, Exhausted why, out string described)
    {
        const asked = switchState(s)["handover"];
        if (asked["ask"].type == Json.Type.string) company.control.withdrawAsk(s.id, asked["ask"].get!string);
        const modelNamed = asked["model"].type != Json.Type.undefined;
        described = company.control.target(modelNamed ? Nullable!string(asked["model"].type == Json.Type.string ? asked["model"].get!string : "default") : Nullable!string.init,
            asked["account_id"].type == Json.Type.int_ ? Nullable!string(company.accounts.get(AccountId(asked["account_id"].get!long)).name) : Nullable!string.init).described;
        const by = asked["by"].type == Json.Type.int_ ? StaffId(asked["by"].get!long) : StaffId.init;
        return give(s.id, exhaustionBrief(company.sessions.get(s.id), from, why, described, by), true).to;
    }

    // The last things said in a session, oldest first, for a successor whose brief the host writes.
    private string lastMessages(const Session s, size_t count = 10, size_t length = 1500)
    {
        import std.datetime.systime : Clock;
        import std.datetime.timezone : UTC;
        import std.string : strip;

        if (s.sdk_session_id.isNull || company.db.context is null) return null;
        const at = Clock.currTime(UTC());
        Turnlet[] said;
        foreach (t; company.records.history(s.id.value, s.sdk_session_id.get))
        {
            if (t.kind != Turnlet.Kind.text || !t.content.strip.length || t.content.canFind(HANDOVER_ASK)) continue;
            // A backend's own notice that the quota ran out is not something the agent said.
            if (t.role == "assistant" && agentBackends.any!(b => !b.quotaRefusal(t.content, at).isNull)) continue;
            said ~= t;
        }
        if (said.length > count) said = said[$ - count .. $];
        if (!said.length) return null;
        return "The last " ~ said.length.to!string ~ " messages of that session, oldest first (tool calls left out). Input at the end with no reply after it was probably never acted on.\n\n"
            ~ said.map!((t) {
                const text = t.content.strip;
                return (t.role == "user" ? "[to you] " : "[you] ") ~ (text.jsLength > length ? text.jsSlice(length) ~ " [… cut]" : text);
            }).join("\n\n");
    }

    /// The brief for a handover the old session cannot write itself. Facts only.
    string exhaustionBrief(const Session s, const Account from, Exhausted why, string to, StaffId by = StaffId.init)
    {
        const name = "S-" ~ s.id.to!string;
        string[] parts = ["[Host-written brief. Your previous session " ~ name ~ " could not write its own: its account " ~ from.name ~ " ran out of quota (" ~ why.reason ~ ")"
            ~ (why.until.length ? ", until " ~ why.until : "") ~ ". " ~ (by ? "@" ~ company.org.staff(by).handle ~ " asked for this handover"
                : "Your role moves waiting work to another account when that happens") ~ ", so you continue on " ~ to ~ ".]"];
        if (s.ticket_id.isNull) parts ~= "No ticket was attached to that session.";
        else
        {
            const t = company.tickets.get(s.ticket_id.get);
            parts ~= "Ticket: T-" ~ t.id.to!string ~ ` "` ~ t.title ~ `" (` ~ cast(string) t.status ~ ")" ~ (t.now.length ? ". Now: " ~ t.now : "");
        }
        if (s.summary.get("").length) parts ~= "Its last summary: " ~ s.summary.get;
        const asked = switchState(s)["handover"];
        if (by && asked.type == Json.Type.object && asked["note"].type == Json.Type.string && asked["note"].get!string.length) parts ~= "Their note: " ~ asked["note"].get!string;
        if (auto last = lastMessages(s)) parts ~= last;
        parts ~= "Before acting, check the state of anything that session was in the middle of. Its full transcript is in " ~ name
            ~ "'s record: read the end of it with record_read if the above is not enough. Anything that was waiting for it follows.";
        return parts.join("\n\n");
    }

    /**
     * An agent gives its brief. A new session of the same agent starts from it, with anything still waiting for
     * the old one, on the target that was asked for; the old session closes when its turn ends. The home
     * directory carries over. With no handover asked for, this is a fresh start on the same model. When the
     * handover was asked to go to another agent, the brief is sent to them instead.
     */
    Given give(SessionId id, string brief, bool hostWritten = false)
    {
        import std.string : strip;
        import headcount.company.startup : entry, Entry;
        import vibe.data.json : serializeToJsonString;

        string refused;
        auto given = db.tx({
            auto s = company.sessions.get(id);
            const me = company.org.staff(s.staff_id);
            auto state = switchState(s);
            const name = "S-" ~ s.id.to!string;
            if (state["to_session"].type == Json.Type.int_) fail(name ~ " already handed over to S-" ~ state["to_session"].get!long.to!string ~ ".");
            if (state["live_handover"].type == Json.Type.object) return giveLive(s, state, brief, refused);
            // The successor runs elsewhere: the account's limit is not its concern.
            if (hostWritten && !s.prompt.isNull)
            {
                const rest = s.prompt.get.replace(LIMIT_RESUME, "").strip;
                s.prompt = rest.length ? Nullable!string(rest) : Nullable!string.init;
            }
            if (brief.strip.length < 80) fail(TOO_SHORT);
            const asked = state["handover"];
            const wasAsked = asked.type == Json.Type.object;
            string rejected(string reason) => "Handover target rejected: " ~ reason ~ " Request a fresh compatible target with session_handover before trying again; " ~ name ~ " stays active.";
            if (wasAsked && asked["failure"].type == Json.Type.string)
            {
                refused = rejected(asked["failure"].get!string);
                return Given.init;
            }
            const modelNamed = wasAsked && asked["model"].type != Json.Type.undefined;
            const askedModel = modelNamed && asked["model"].type == Json.Type.string ? Nullable!string(asked["model"].get!string) : Nullable!string.init;
            const askedAccount = wasAsked && asked["account_id"].type == Json.Type.int_ ? Nullable!AccountId(AccountId(asked["account_id"].get!long)) : Nullable!AccountId.init;
            Execution runs = company.control.execution(s);
            bool reselected, reselectedExplicit;
            Nullable!Selection selection;
            try
            {
                company.control.resolve(s, modelNamed, askedModel, askedAccount);
                // The successor is a new session: it never inherits a disabled account. With none named it gets the usual selection, and fails only when nothing enabled is left.
                if (askedAccount.isNull && !runs.account.isNull && runs.account.get.disabled)
                {
                    auto role = s.position_id.isNull ? Nullable!Position.init : Nullable!Position(company.org.position(s.position_id.get));
                    if (role.isNull)
                    {
                        auto seats = company.org.seatsOf(me.id);
                        if (seats.length) role = seats[0];
                    }
                    selection = company.runtimes.selectFor(me, role);
                    reselected = true;
                    Nullable!Account account;
                    Nullable!string chosenModel;
                    if (!selection.isNull && !selection.get.choice.isNull)
                    {
                        account = Nullable!Account(cast(Account) selection.get.choice.get.account);
                        chosenModel = selection.get.choice.get.model;
                        reselectedExplicit = selection.get.explicit;
                    }
                    else
                    {
                        auto runtime = company.runtimes.resolve(me, role);
                        account = runtime.account.isNull ? company.accounts.fallback() : runtime.account;
                        chosenModel = runtime.model;
                    }
                    if (account.isNull) throw new RoleAccountUnavailable("no enabled account for @" ~ me.handle);
                    runs = Execution(company.accounts.runtimeOf(account), chosenModel, account);
                    // A model that was asked for must suit the new account.
                    if (!askedModel.isNull)
                    {
                        const wanted = company.control.target(askedModel, Nullable!string(account.get.name));
                        if (wanted.provider.length && wanted.provider != account.get.provider) fail(askedModel.get ~ " is not a " ~ account.get.provider ~ " model.");
                    }
                }
            }
            catch (HeadcountError e)
            {
                if (!wasAsked) throw e;
                // The mark and the notice are made together, so that a retry neither falls back in silence nor reports the failure twice.
                auto marked = state.clone;
                marked["handover"]["failure"] = e.msg;
                company.control.store(s.id, marked);
                StaffId[] told;
                if (asked["by"].type == Json.Type.int_) told ~= StaffId(asked["by"].get!long);
                foreach (m; company.org.managersOf(me))
                    if (!told.canFind(m.id)) told ~= m.id;
                company.events.emit(Emit(type: "session.handover_failed", entity: company.refer(s.id), urgent: true, notify: told,
                    summary: name ~ " (@" ~ me.handle ~ ") could not hand over: " ~ e.msg ~ " Request a fresh compatible target; the source and waiting work remain."));
                refused = rejected(e.msg);
                return Given.init;
            }

            auto next = Json(["from_session": Json(s.id.value)]);
            if (reselected)
            {
                if (runs.model.isNull) next["backend_default"] = true;
                if (reselectedExplicit) next["explicit"] = true;
            }
            else
                foreach (key; ["backend_default", "explicit"])
                    if (state[key].type != Json.Type.undefined) next[key] = state[key];
            if (wasAsked && (modelNamed || !askedAccount.isNull))
            {
                auto pending = Json.emptyObject;
                if (modelNamed) pending["model"] = asked["model"];
                if (!askedAccount.isNull) pending["account_id"] = askedAccount.get.value;
                pending["effort"] = asked["effort"].type == Json.Type.string ? asked["effort"] : Json(null);
                pending["by"] = asked["by"];
                pending["at"] = now();
                next["pending"] = pending;
            }
            const waiting = s.prompt.get("");
            const prompt = !company.kb.startupGuidance().isNull
                ? entry(Entry.handover, ["task.previousSession": name, "task.brief": brief.strip, "task.waitinginput": waiting.length ? "\n\n## Pending input\n\n" ~ waiting : ""])
                : HANDOVER_INTRO.replace("S-0", name) ~ "\n\n" ~ brief.strip ~ (waiting.length ? "\n\n[Waiting for you when the handover happened]\n" ~ waiting : "");
            // A fresh session of the backend's own inherits what the source ran with, not today's settings of its person or role.
            // A first prompt already prepared and still waiting in the source's queue travels as it is.
            const carriesFirstPrompt = s.status != SessionStatus.running && s.first_prompt_state == 1 && waiting.length > 0;
            const folders = s.position_id.isNull ? null : company.roles.folders(s.position_id.get).map!(f => f.id).array;
            Nullable!string effort;
            if (wasAsked) effort = asked["effort"].type == Json.Type.string ? Nullable!string(asked["effort"].get!string) : Nullable!string.init;
            else if (!reselected) effort = s.effort;
            const to = SessionId(db.insert("INSERT INTO sessions (staff_id,position_id,status,prompt,prompt_convs,prompt_wake,ticket_id,home_dir,switch_json,runtime,model,account_id,effort,"
                ~ "first_prompt_state,role_workdir_ids,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", s.staff_id, s.position_id, "queued", prompt,
                s.prompt_convs.length ? s.prompt_convs : "[]", mergeWake([WakeCause.start, WakeCause.handover], waiting.length ? parseWake(s.prompt_wake) : null), s.ticket_id, s.home_dir,
                next.toString, runs.provider, runs.model, runs.account.isNull ? Nullable!AccountId.init : Nullable!AccountId(runs.account.get.id), effort, carriesFirstPrompt ? 1 : 0,
                serializeToJsonString(folders), now(), now()));
            // Only this replacement of a worker by itself inherits the session's own folders.
            db.run("UPDATE sessions SET additional_workdirs=(SELECT additional_workdirs FROM sessions WHERE id=?) WHERE id=?", s.id, to);
            if (!selection.isNull && !selection.get.choice.isNull) company.sessions.selected(to, me.id, selection.get, runs.provider);
            db.run("UPDATE sessions SET end_requested=1, prompt=NULL, prompt_convs='[]', prompt_wake='[]', summary=?, updated_at=? WHERE id=?", "Handed over to S-" ~ to.to!string ~ ".", now(), s.id);
            // A session that is not in a turn has no turn end to close it: it closes now.
            if (s.status != SessionStatus.running) db.run("UPDATE sessions SET status='done', ended_at=? WHERE id=?", now(), s.id);
            auto closed = state.clone;
            closed.remove("handover");
            closed.remove("pending");
            closed["to_session"] = to.value;
            company.control.store(s.id, closed);
            // A handover the host made, the account having run out, is the host's in the audit, not the agent's.
            const byHost = hostWritten || (wasAsked && asked["by"].type != Json.Type.int_);
            company.events.emit(Emit(type: "session.handover", entity: company.refer(s.id), actor: byHost ? StaffId.init : me.id, notify: company.org.managersOf(me).map!(m => m.id).array,
                summary: (byHost ? "The host handed @" ~ me.handle ~ "'s" : "@" ~ me.handle ~ " handed") ~ " " ~ name ~ " over to S-" ~ to.to!string
                    ~ (s.ticket_id.isNull ? "" : " (T-" ~ s.ticket_id.get.to!string ~ ")"),
                payload: Json(["by": Json(byHost ? "host" : "agent"), "from_session": Json(s.id.value), "to_session": Json(to.value)])));
            return Given(s.id, to);
        });
        if (refused.length) fail(refused);
        return given;
    }

    // ── to another agent, at work now ──

    private static struct Work
    {
        Ticket[] tickets;
        Item[] reviews;
    }

    // What a handover to another agent moves: the source's open tickets, assigned or owned, and its open review checks on open tickets.
    private Work work(StaffId source)
    {
        return Work(db.list!Ticket("SELECT * FROM tickets WHERE status NOT IN ('done','cancelled') AND (assignee_id=? OR owner_id=?) ORDER BY id", source, source),
            db.list!Item("SELECT i.* FROM items i JOIN tickets t ON t.id=i.owner_id WHERE i.owner_type='ticket' AND i.reviewer_id=? AND i.state='open'
                AND t.status NOT IN ('done','cancelled') ORDER BY i.id", source));
    }

    /**
     * Why one agent cannot take over another's work now, or null. It is asked when the handover is requested,
     * when the brief is given, and again as the work moves. With `needLive` the target must have a live session
     * to receive the brief, which is no longer needed once they have it.
     */
    string liveBlocker(const Staff source, const Staff target, bool needLive)
    {
        if (target.id == source.id) return "An agent cannot hand over to itself.";
        if (target.kind != StaffKind.agent) return "@" ~ target.handle ~ " is a human; hand work to a human by reassigning the tickets.";
        if (!target.admin_retired_at.isNull || target.status == StaffStatus.retired) return "@" ~ target.handle ~ " is retired.";
        if (target.status == StaffStatus.paused) return "@" ~ target.handle ~ " is paused. Resume them first, or pick someone else.";
        auto theirs = company.sessions.active(target.id);
        if (needLive && theirs.isNull) return "@" ~ target.handle ~ " has no live session. Pick an agent who is at work now.";
        if (needLive && theirs.get.end_requested) return "@" ~ target.handle ~ "'s session S-" ~ theirs.get.id.to!string ~ " is ending. Pick an agent who is at work now.";
        if (!theirs.isNull)
        {
            const own = switchState(theirs.get)["live_handover"];
            if (own.type == Json.Type.object && own["failure"].type != Json.Type.string) return "@" ~ target.handle ~ " is handing over their own work. Pick someone else.";
        }
        foreach (seat; company.org.seatsOf(source.id))
            if (seat.kind != PositionKind.worker) return "@" ~ source.handle ~ " holds the standing role " ~ seat.slug ~ "; hand that over through its seat, not here.";
        auto request = db.get("SELECT id FROM requests WHERE status='open' AND (asker_id=? OR to_id=?) ORDER BY id", source.id, source.id);
        if (request.found) return "@" ~ source.handle ~ " has open request D-" ~ request["id"].get!long.to!string ~ ". Answer or withdraw it first.";
        auto project = db.get("SELECT slug FROM projects WHERE lead_id=?", source.id);
        if (project.found) return "@" ~ source.handle ~ " leads project P:" ~ project["slug"].get!string ~ ". Give it a new lead first.";
        auto reports = company.org.reportsOf(source);
        if (reports.length)
            return "@" ~ reports[0].handle ~ " reports to @" ~ source.handle ~ ". Give them another manager" ~ (reports[0].manager_id.isNull ? " or reporting line" : "") ~ " first.";
        const moving = work(source.id);
        // Independence both ways: the target must not end up reviewing work it is given, nor be given work it reviews.
        foreach (t; moving.tickets)
            if (db.get("SELECT 1 FROM items WHERE owner_type='ticket' AND owner_id=? AND reviewer_id=? AND state<>'struck'", t.id, target.id).found)
                return "@" ~ target.handle ~ " reviews T-" ~ t.id.to!string ~ ", so it cannot also take it over. Pick someone else or reroute that review first.";
        foreach (item; moving.reviews)
        {
            auto t = company.tickets.get(TicketId(item.owner_id));
            auto round = db.get("SELECT requester_id FROM review_rounds WHERE item_id=? ORDER BY round DESC LIMIT 1", item.id);
            // After the move, the tickets the source owned or was assigned are the target's too.
            if (t.assignee_id == Nullable!StaffId(source.id)) t.assignee_id = target.id;
            if (t.owner_id == Nullable!StaffId(source.id)) t.owner_id = target.id;
            const reason = company.reviews.ineligible(target, t, round.found ? StaffId(round["requester_id"].get!long) : item.reviewer_id.get, true);
            if (reason.length) return "@" ~ target.handle ~ " cannot take over the review of T-" ~ t.id.to!string ~ ": " ~ reason ~ ".";
        }
        return null;
    }

    /**
     * Ask an agent to hand its work over to another who is at work now. The source is asked for a brief, which
     * reaches the target as a notice in their running session. Once they have received it the host moves the
     * source's tickets and review checks to them and retires the source. For people and the source's managers.
     */
    string requestLive(StaffId by, string sourceHandle, string targetHandle, string note = null)
    {
        import std.string : strip, stripLeft;

        return db.tx({
            const me = company.org.staff(by), source = company.org.staff(sourceHandle.stripLeft("@")), target = company.org.staff(targetHandle.stripLeft("@"));
            if (source.kind != StaffKind.agent) fail("@" ~ source.handle ~ " is a human; only agents hand over here.");
            if (me.kind != StaffKind.human && !company.org.managersOf(source).any!(m => m.id == me.id)) fail("Only a human or @" ~ source.handle ~ "'s manager can hand their work over.");
            if (source.status != StaffStatus.active) fail("@" ~ source.handle ~ " is " ~ cast(string) source.status ~ "; only an active agent can hand over.");
            auto current = company.sessions.active(source.id);
            if (current.isNull) fail("@" ~ source.handle ~ " has no live session to hand over from.");
            const s = current.get;
            const name = "S-" ~ s.id.to!string;
            auto state = switchState(s);
            if (state["handover"].type != Json.Type.undefined || state["pending"].type != Json.Type.undefined || state["seed"].type != Json.Type.undefined)
                fail(name ~ " already has a model change or handover waiting. Let it finish first.");
            const earlier = state["live_handover"];
            if (earlier.type == Json.Type.object && earlier["failure"].type != Json.Type.string)
                fail("@" ~ source.handle ~ " is already handing over to @" ~ company.org.staff(StaffId(earlier["to"].get!long)).handle ~ ".");
            if (auto blocker = liveBlocker(source, target, true)) fail(blocker);
            const text = note.strip.length ? note.strip.jsSlice(2000) : null;
            auto asked = Json(["to": Json(target.id.value), "by": Json(by.value), "at": Json(now())]);
            if (text.length) asked["note"] = text;
            state["live_handover"] = asked;
            company.control.store(s.id, state);
            company.sessions.queue(source.id, "[Handover requested by @" ~ me.handle ~ "] Hand all your work over to @" ~ target.handle ~ " (" ~ target.name ~ "). "
                ~ (text.length ? "Note: " ~ text ~ "\n" : "") ~ LIVE_HANDOVER_ASK, Queue(wake: [WakeCause.handover]));
            company.events.emit(Emit(type: "session.live_handover_requested", entity: company.refer(s.id), actor: by, notify: managersBut(source, by),
                summary: "@" ~ me.handle ~ " asked @" ~ source.handle ~ " (" ~ name ~ ") to hand their work over to @" ~ target.handle));
            return "Asked @" ~ source.handle ~ " to write a brief for @" ~ target.handle ~ ". Their tickets and review checks move, and " ~ name ~ " closes, once @" ~ target.handle
                ~ " has received it.";
        });
    }

    /// Mark a handover to another agent failed: the source keeps everything, and those concerned are told.
    package void failLive(const Session s, Json state, string reason)
    {
        const asked = state["live_handover"];
        const source = company.org.staff(s.staff_id), target = company.org.staff(StaffId(asked["to"].get!long));
        const given = asked["given_at"].type == Json.Type.string;
        auto marked = state.clone;
        marked["live_handover"]["failure"] = reason;
        company.control.store(s.id, marked);
        StaffId[] told = [StaffId(asked["by"].get!long)];
        void tell(StaffId id)
        {
            if (!told.canFind(id)) told ~= id;
        }

        foreach (m; company.org.managersOf(source)) tell(m.id);
        if (given)
        {
            tell(target.id);
            tell(source.id);
        }
        company.events.emit(Emit(type: "session.live_handover_failed", entity: company.refer(s.id), urgent: true, explicitOnly: true, notify: told,
            summary: "@" ~ source.handle ~ " (S-" ~ s.id.to!string ~ ") could not hand over to @" ~ target.handle ~ ": " ~ reason ~ " @" ~ source.handle ~ " keeps all their work"
                ~ (given ? "; @" ~ target.handle ~ ", disregard that handover brief" : "") ~ "."));
    }

    /**
     * Finish each handover to another agent whose brief has reached them. Received means the notice was
     * delivered, or is claimed by the session that was to receive it: a claimed message that fails is given
     * again as that session's next prompt, so it cannot be lost. If that session ends first, or the target is
     * retired, the handover fails and the source keeps everything. A source in the middle of a turn, or with
     * a delivery of its own under way, is left for a later pass. Returns what was done, a line each.
     */
    string[] completeLive()
    {
        string[] done;
        foreach (row; db.all(`SELECT id FROM sessions WHERE status IN ('idle','queued','running')
                AND json_extract(switch_json,'$.live_handover.event_id') IS NOT NULL AND json_extract(switch_json,'$.live_handover.failure') IS NULL
                AND json_extract(switch_json,'$.live_handover.completed_at') IS NULL ORDER BY id`))
        {
            const line = db.tx(() => completeOne(SessionId(row["id"].get!long)));
            if (line.length) done ~= line;
        }
        return done;
    }

    private string completeOne(SessionId id)
    {
        import std.regex : regex, replaceAll;
        import headcount.company.events : BROADCAST_TYPE;
        import headcount.notices : awarenessNoticeSql, QUIET_TYPES;

        const s = company.sessions.get(id);
        auto state = switchState(s);
        const asked = state["live_handover"];
        static bool live(SessionStatus status) => status == SessionStatus.idle || status == SessionStatus.queued || status == SessionStatus.running;
        if (asked.type != Json.Type.object || asked["event_id"].type != Json.Type.int_ || has(asked["failure"]) || has(asked["completed_at"]) || !live(s.status)) return null;
        const source = company.org.staff(s.staff_id), target = company.org.staff(StaffId(asked["to"].get!long));
        const by = StaffId(asked["by"].get!long);
        auto notice = db.get("SELECT delivered_at, claimed_session FROM notices WHERE event_id=? AND staff_id=?", asked["event_id"].get!long, target.id);
        if (!notice.found)
        {
            failLive(s, state, "the brief notice to the target is gone.");
            return null;
        }
        if (target.status == StaffStatus.retired || !target.admin_retired_at.isNull)
        {
            failLive(s, state, "@" ~ target.handle ~ " was retired before taking over.");
            return null;
        }
        // Receipt counts only in the session named when the brief was given. If that one has ended or is ending, or the
        // target has any later session, which could have taken the delivery, the source keeps everything.
        const named = asked["to_session"].type == Json.Type.int_ ? SessionId(asked["to_session"].get!long) : SessionId.init;
        auto receiving = named ? db.one!Session("SELECT * FROM sessions WHERE id=? AND staff_id=?", named, target.id) : Nullable!Session.init;
        if (receiving.isNull || !live(receiving.get.status) || receiving.get.end_requested
            || db.get("SELECT 1 FROM sessions WHERE staff_id=? AND id>?", target.id, receiving.get.id).found)
        {
            failLive(s, state, "@" ~ target.handle ~ "'s receiving session " ~ (named ? "S-" ~ named.to!string ~ " " : "") ~ "ended before the handover completed.");
            return null;
        }
        // Not received yet: a paused target waits here.
        if (notice["delivered_at"].type != Json.Type.string && (notice["claimed_session"].type != Json.Type.int_ || notice["claimed_session"].get!long != receiving.get.id.value)) return null;
        if (s.status == SessionStatus.running || db.get("SELECT 1 FROM notices WHERE staff_id=? AND claimed_session IS NOT NULL AND delivered_at IS NULL", source.id).found) return null;
        if (auto blocker = liveBlocker(source, target, false))
        {
            failLive(s, state, blocker);
            return null;
        }

        const at = now();
        const moving = work(source.id);
        const from = " (live handover from S-" ~ s.id.to!string ~ ")";
        foreach (t; moving.tickets)
        {
            string[] roles;
            if (t.assignee_id == Nullable!StaffId(source.id)) roles ~= "assignee";
            if (t.owner_id == Nullable!StaffId(source.id)) roles ~= "owner";
            // The owner moves only where the source owns it. Work directories follow the assignee at the target's next turn.
            db.run("UPDATE tickets SET assignee_id=CASE WHEN assignee_id=? THEN ? ELSE assignee_id END, owner_id=CASE WHEN owner_id=? THEN ? ELSE owner_id END WHERE id=?",
                source.id, target.id, source.id, target.id, t.id);
            company.tickets.log(t.id, by, "change", roles.join(" and ") ~ ": @" ~ source.handle ~ " → @" ~ target.handle ~ from);
        }
        foreach (item; moving.reviews)
        {
            db.run("UPDATE items SET reviewer_id=?, text=?, updated_by=?, updated_at=? WHERE id=?", target.id,
                item.text.replaceAll(regex("@" ~ source.handle ~ "(?![a-z0-9_-])"), "@" ~ target.handle), by, at, item.id);
            // Only the open round is rerouted: one submitted or superseded stays as it was reviewed.
            db.run("UPDATE review_rounds SET reviewer_id=? WHERE item_id=? AND reviewer_id=? AND result_json IS NULL AND superseded_at IS NULL", target.id, item.id, source.id);
            company.tickets.log(TicketId(item.owner_id), by, "change", "review check #" ~ item.id.to!string ~ ": @" ~ source.handle ~ " → @" ~ target.handle ~ from);
        }
        // Only what the target could read for themselves is passed on: notices not yet delivered, and those delivered since the
        // brief that still wait in the source's queue, for the tickets that moved and the conversations the target is in.
        // What was typed into the source's session stays with it.
        bool[long] moved;
        foreach (t; moving.tickets) moved[t.id.value] = true;
        foreach (item; moving.reviews) moved[item.owner_id] = true;
        long[] leftover;
        foreach (n; db.all("SELECT n.event_id, n.urgent, n.body, n.created_at, e.type, e.entity_type, e.entity_id FROM notices n JOIN events e ON e.id=n.event_id
                WHERE n.staff_id=? AND e.type<>? AND (n.delivered_at IS NULL OR (?=1 AND n.delivered_at>=?)) AND NOT " ~ awarenessNoticeSql(QUIET_TYPES) ~ " ORDER BY n.id",
                source.id, BROADCAST_TYPE, s.prompt.get("").length ? 1 : 0, asked["given_at"].type == Json.Type.string ? asked["given_at"].get!string : at))
        {
            const kind = n["entity_type"].get!string;
            const entity = n["entity_id"].get!long;
            const readable = n["type"].get!string != "session.input" && ((kind == "ticket" && entity in moved)
                || (kind == "conversation" && db.get("SELECT 1 FROM conversation_members WHERE conversation_id=? AND staff_id=?", entity, target.id).found));
            if (readable)
            {
                if (!db.get("SELECT 1 FROM notices WHERE event_id=? AND staff_id=?", n["event_id"].get!long, target.id).found)
                    db.run("INSERT INTO notices (staff_id,event_id,urgent,body,created_at,broadcast_pending) VALUES (?,?,?,?,?,0)", target.id, n["event_id"].get!long, n["urgent"].get!long,
                        n["body"].get!string, n["created_at"].get!string);
            }
            else if (kind == "conversation" && !leftover.canFind(entity)) leftover ~= entity;
        }
        db.run("UPDATE notices SET delivered_at=?, read_at=COALESCE(read_at,?), broadcast_pending=0 WHERE staff_id=? AND delivered_at IS NULL", at, at, source.id);

        db.run("UPDATE sessions SET prompt=NULL, prompt_convs='[]', prompt_wake='[]', updated_at=? WHERE id=?", at, s.id);
        auto marked = state.clone;
        marked["live_handover"]["completed_at"] = at;
        company.control.store(s.id, marked);
        company.sessions.close(s.id, "Handed over to @" ~ target.handle ~ " (S-" ~ receiving.get.id.to!string ~ ").", by);
        company.org.retire(source.id);
        db.run("UPDATE staff SET admin_retired_at=? WHERE id=?", at, source.id);
        db.run("DELETE FROM subscriptions WHERE staff_id=?", source.id);
        auto list = moving.tickets.map!(t => "T-" ~ t.id.to!string).array ~ moving.reviews.map!(i => "review #" ~ i.id.to!string ~ " (T-" ~ i.owner_id.to!string ~ ")").array;
        const summary = "@" ~ source.handle ~ " handed over to @" ~ target.handle ~ ": " ~ (list.length ? list.join(", ") : "no open tickets or reviews") ~ ". S-" ~ s.id.to!string
            ~ " closed and @" ~ source.handle ~ " retired.";
        StaffId[] told = [target.id];
        foreach (person; [by] ~ company.org.managersOf(source).map!(m => m.id).array ~ company.org.managersOf(target).map!(m => m.id).array)
            if (!told.canFind(person)) told ~= person;
        company.events.emit(Emit(type: "session.live_handover_completed", entity: company.refer(s.id), actor: by, explicitOnly: true, notify: told, summary: summary,
            noticeBody: summary ~ (leftover.length ? " Unread for @" ~ source.handle ~ " in " ~ leftover.map!(c => "C-" ~ c.to!string).join(", ") ~ "; ask the owner to add you if you need them." : "")
                ~ (moving.tickets.any!(t => t.assignee_id == Nullable!StaffId(source.id)) ? " Workdirs of the moved tickets are granted from your next turn." : "")));
        return summary;
    }

    // The brief of a handover to another agent: it goes to them as a notice. The source stays live until they have it.
    private Given giveLive(const Session s, Json state, string brief, out string refused)
    {
        import std.string : strip;

        const asked = state["live_handover"];
        const source = company.org.staff(s.staff_id), target = company.org.staff(StaffId(asked["to"].get!long));
        const name = "S-" ~ s.id.to!string;
        if (asked["failure"].type == Json.Type.string)
        {
            refused = "The handover to @" ~ target.handle ~ " failed: " ~ asked["failure"].get!string ~ " Keep working; ask whoever requested it to choose again.";
            return Given.init;
        }
        if (asked["given_at"].type == Json.Type.string) fail("Your brief already went to @" ~ target.handle ~ ". Stop here; the handover completes once they have received it.");
        if (brief.strip.length < 80) fail(TOO_SHORT);
        if (auto blocker = liveBlocker(source, target, true))
        {
            failLive(s, state, blocker);
            refused = "Handover rejected: " ~ blocker ~ " You keep your work; carry on.";
            return Given.init;
        }
        const moving = work(source.id);
        const requester = company.org.staff(StaffId(asked["by"].get!long));
        string[] list;
        foreach (t; moving.tickets) list ~= "T-" ~ t.id.to!string ~ (t.assignee_id == Nullable!StaffId(source.id) ? "" : " (as owner)");
        foreach (i; moving.reviews) list ~= "review check #" ~ i.id.to!string ~ " on T-" ~ i.owner_id.to!string;
        const note = asked["note"].type == Json.Type.string ? asked["note"].get!string : null;
        const body = "[Handover to you from @" ~ source.handle ~ ", requested by @" ~ requester.handle ~ "] @" ~ source.handle ~ " is handing their work over to you. Once this reaches you, "
            ~ (list.length ? "these move to you: " ~ list.join(", ") : "their session closes (they hold no open tickets or reviews)") ~ ", and @" ~ source.handle ~ " is retired. "
            ~ "Fit it in alongside your current work. Ticket workdirs are granted from your next turn. To page their record, use record_read (session " ~ name ~ ")."
            ~ (note.length ? "\nNote from @" ~ requester.handle ~ ": " ~ note : "") ~ "\n\n## Brief from @" ~ source.handle ~ "\n\n" ~ brief.strip;
        const event = company.events.emit(Emit(type: "session.live_handover", entity: company.refer(s.id), actor: source.id, explicitOnly: true, notify: [target.id],
            summary: "@" ~ source.handle ~ " (" ~ name ~ ") gave @" ~ target.handle ~ " a handover brief", noticeBody: body,
            payload: Json(["from_session": Json(s.id.value), "to": Json(target.id.value)])));
        if (!db.get("SELECT 1 FROM notices WHERE event_id=? AND staff_id=?", event, target.id).found)
        {
            const why = "the brief could not be addressed to @" ~ target.handle ~ ".";
            failLive(s, state, why);
            refused = "Handover rejected: " ~ why ~ " You keep your work; carry on.";
            return Given.init;
        }
        // Receipt is bound to the session that is live now: a later session of the target never authorises the transfer.
        const receiving = company.sessions.active(target.id).get.id;
        auto marked = state.clone;
        marked["live_handover"]["brief"] = brief.strip;
        marked["live_handover"]["given_at"] = now();
        marked["live_handover"]["event_id"] = event.value;
        marked["live_handover"]["to_session"] = receiving.value;
        company.control.store(s.id, marked);
        return Given(s.id, receiving, "@" ~ target.handle);
    }
}

unittest
{
    import core.time : hours;
    import std.algorithm : startsWith;
    import std.datetime.systime : Clock;
    import std.datetime.timezone : UTC;
    import std.exception : collectExceptionMsg;
    import std.string : indexOf;

    import headcount.agent : AccountKind, Model, UsageReading, UsageWindow, WEEK_MS;
    import headcount.company : testCompany, testPosition;
    import headcount.company.accounts : AccountSpec;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;
    import headcount.db : timestamp;

    auto company = testCompany();
    scope (exit) company.close();
    company.accounts.hostAccount = "";
    const at = Clock.currTime(UTC());
    UsageReading seen;
    seen.ok = true;
    seen.checked_at = at.timestamp;
    Model opus = {id: "claude-opus-5-5", effort_levels: ["low", "high"]};
    seen.models = [opus];
    seen.windows = [UsageWindow(Nullable!string("claude:seven_day"), Nullable!long(WEEK_MS), "Weekly", Nullable!double(20), Nullable!string((at + 1.hours).timestamp))];
    foreach (name; ["main", "spare"])
    {
        AccountSpec spec = {name: name, provider: "claude", kind: AccountKind.profile, value: "C:/profiles/" ~ name};
        company.accounts.setUsage(company.accounts.define(spec).id, seen);
    }
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    StaffId agent(string handle) => company.org.hire(Hire(handle: handle, kind: StaffKind.agent, position: "coder", manager: "manu", account: "main", model: "claude-opus-5-5")).id;
    const ada = agent("ada"), bea = agent("bea"), cy = agent("cy");
    auto handovers = company.handovers;
    enum BRIEF = "The store is half written: the schema is in, the migrations are not. Next: write the migrations, then the tests. Files: source/store.d.";

    // Asked by a manager, an agent is told what to write; its brief starts a fresh session on the account named and closes the old one.
    const first = company.sessions.queue(ada, "Write the store");
    const name = "S-" ~ first.to!string;
    assert(collectExceptionMsg(handovers.request(bea, "ada", Nullable!string.init, Nullable!string.init)).length);
    const asked = handovers.request(manu, "ada", Nullable!string.init, Nullable!string("spare"), Nullable!string("low"), "Mind the migrations");
    assert(asked == "Asked @ada to hand over " ~ name ~ " to on spare. A new session starts when they give their brief.", asked);
    auto waiting = company.sessions.get(first);
    assert(waiting.prompt.get.indexOf("[Handover requested by @manu] Hand your work over to a fresh session of yourself on ") > 0 && waiting.prompt.get.indexOf("Note: Mind the migrations\n" ~ HANDOVER_ASK) > 0);
    assert(switchState(waiting)["handover"]["by"].get!long == manu.value && switchState(waiting)["handover"]["effort"].get!string == "low");
    assert(collectExceptionMsg(handovers.give(first, "Too short")) == TOO_SHORT);
    // The account it is to go to is needed, before it hands over and until its successor has moved there.
    assert(collectExceptionMsg(company.accounts.remove("spare")) == "Account spare is still used by session " ~ name ~ ". Switch it to another account or end it first.");
    const given = handovers.give(first, "  " ~ BRIEF ~ "\n");
    assert(given.from == first && given.to.value > first.value && !given.target.length);
    const old = company.sessions.get(first), next = company.sessions.get(given.to);
    assert(old.status == SessionStatus.done && old.prompt.isNull && old.summary.get == "Handed over to S-" ~ given.to.to!string ~ "." && switchState(old)["to_session"].get!long == given.to.value
        && switchState(old)["handover"].type == Json.Type.undefined);
    // The successor is queued as the source ran, with the move to the target pending for its first turn.
    assert(next.status == SessionStatus.queued && next.staff_id == ada && company.accounts.get(next.account_id.get).name == "main" && next.model.get == "claude-opus-5-5" && next.effort.get == "low"
        && next.prompt_wake == `["start","handover"]` && switchState(next)["from_session"].get!long == first.value && switchState(next)["pending"]["account_id"].get!long == company.accounts.get("spare").id.value);
    assert(collectExceptionMsg(company.accounts.remove("spare")) == "Account spare is still used by session S-" ~ given.to.to!string ~ ". Switch it to another account or end it first.");
    assert(next.prompt.get.startsWith(HANDOVER_INTRO.replace("S-0", name) ~ "\n\n" ~ BRIEF ~ "\n\n[Waiting for you when the handover happened]\nWrite the store"), next.prompt.get);
    assert(collectExceptionMsg(handovers.give(first, BRIEF)) == name ~ " already handed over to S-" ~ given.to.to!string ~ ".");
    assert(collectExceptionMsg(handovers.request(manu, name, Nullable!string.init, Nullable!string.init)) == name ~ " is done; only a live session can hand over.");

    // Unasked, a brief is a fresh start on what the session ran with. An agent asking for its own handover is told what to write.
    assert(handovers.request(ada, "ada", Nullable!string.init, Nullable!string.init) == "Write your brief and call handover_give. " ~ HANDOVER_ASK);
    const again = handovers.give(given.to, BRIEF);
    const third = company.sessions.get(again.to);
    assert(company.accounts.get(third.account_id.get).name == "main" && switchState(third)["pending"].type == Json.Type.undefined);

    // To another agent: only one who is at work now, and never oneself or a person.
    assert(collectExceptionMsg(handovers.requestLive(bea, "ada", "cy")) == "Only a human or @ada's manager can hand their work over.");
    assert(collectExceptionMsg(handovers.requestLive(manu, "manu", "bea")) == "@manu is a human; only agents hand over here.");
    assert(collectExceptionMsg(handovers.requestLive(manu, "bea", "ada")) == "@bea has no live session to hand over from.");
    assert(collectExceptionMsg(handovers.requestLive(manu, "@ada", "@ada")) == "An agent cannot hand over to itself.");
    assert(collectExceptionMsg(handovers.requestLive(manu, "ada", "manu")) == "@manu is a human; hand work to a human by reassigning the tickets.");
    assert(collectExceptionMsg(handovers.requestLive(manu, "ada", "bea")) == "@bea has no live session. Pick an agent who is at work now.");
    const theirs = company.sessions.queue(bea, "Review the parser");
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Write the store", assignee: "ada"));
    const source = "S-" ~ again.to.to!string;
    assert(handovers.requestLive(manu, "ada", "bea", "  Mention the schema  ") == "Asked @ada to write a brief for @bea. Their tickets and review checks move, and " ~ source ~ " closes, once @bea has received it.");
    assert(company.sessions.get(again.to).prompt.get.indexOf("[Handover requested by @manu] Hand all your work over to @bea (bea). Note: Mention the schema\n" ~ LIVE_HANDOVER_ASK) >= 0,
        company.sessions.get(again.to).prompt.get);
    assert(collectExceptionMsg(handovers.requestLive(manu, "ada", "cy")) == "@ada is already handing over to @bea.");

    // The brief goes to the target as a notice; the source stays live and holds its work until the host sees it received.
    const sent = handovers.give(again.to, BRIEF);
    assert(sent == Given(again.to, theirs, "@bea"));
    const live = switchState(company.sessions.get(again.to))["live_handover"];
    assert(live["brief"].get!string == BRIEF && live["to_session"].get!long == theirs.value && company.sessions.get(again.to).status == SessionStatus.queued);
    const body = company.db.get("SELECT body FROM notices WHERE event_id=? AND staff_id=?", live["event_id"].get!long, bea)["body"].get!string;
    assert(body == "[Handover to you from @ada, requested by @manu] @ada is handing their work over to you. Once this reaches you, these move to you: T-" ~ ticket.to!string
        ~ ", and @ada is retired. Fit it in alongside your current work. Ticket workdirs are granted from your next turn. To page their record, use record_read (session " ~ source
        ~ ").\nNote from @manu: Mention the schema\n\n## Brief from @ada\n\n" ~ BRIEF, body);
    assert(collectExceptionMsg(handovers.give(again.to, BRIEF)) == "Your brief already went to @bea. Stop here; the handover completes once they have received it.");
    assert(company.tickets.get(ticket).assignee_id.get == ada);

    // One that failed is said so to the source, who keeps working.
    handovers.failLive(company.sessions.get(again.to), switchState(company.sessions.get(again.to)), "@bea was retired before taking over.");
    assert(collectExceptionMsg(handovers.give(again.to, BRIEF)) == "The handover to @bea failed: @bea was retired before taking over. Keep working; ask whoever requested it to choose again.");

    // A brief the host writes says why, and what is known.
    const main = company.accounts.get("main");
    const written = handovers.exhaustionBrief(company.sessions.get(theirs), main, Exhausted("weekly limit", "2027-01-01T00:00:00.000Z"), "spare", manu);
    assert(written.startsWith("[Host-written brief. Your previous session S-" ~ theirs.to!string ~ " could not write its own: its account main ran out of quota (weekly limit), until "
        ~ "2027-01-01T00:00:00.000Z. @manu asked for this handover, so you continue on spare.]\n\nNo ticket was attached to that session.\n\nBefore acting, check the state of"), written);

    // Queued work whose account ran out follows its role: nothing moves until the role says so, then it goes to the other account it offers.
    alias Outcome = Handovers.Migration.Outcome;
    const coder = company.org.position("coder").id;
    const spare = company.accounts.get("spare");
    company.db.run("UPDATE positions SET worker_model_pairs=? WHERE id=?", `[{"account_id":` ~ main.id.to!string ~ `,"account":"main","model":"claude-opus-5-5"},{"account_id":`
        ~ spare.id.to!string ~ `,"account":"spare","model":"claude-opus-5-5"}]`, coder);
    const dee = company.org.hire(Hire(handle: "dee", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const stuck = SessionId(company.db.insert("INSERT INTO sessions (staff_id,position_id,status,prompt,runtime,model,account_id,created_at,updated_at) VALUES (?,?,'queued','Go on.','claude','claude-opus-5-5',?,?,?)",
        dee, coder, main.id, now(), now()));
    const why = Exhausted("weekly limit used up");
    assert(handovers.dispatchTarget(company.sessions.get(stuck)).account.get.name == "main");
    assert(handovers.migrate(stuck, main.id, why).outcome == Outcome.skip && handovers.migrate(stuck, spare.id, why).outcome == Outcome.skip);
    company.db.run("UPDATE positions SET exhaustion_migration='swap' WHERE id=?", coder);
    const moved = handovers.migrate(stuck, main.id, why);
    assert(moved.outcome == Outcome.swap && moved.to == "claude-opus-5-5 on spare" && moved.session == stuck, moved.reason);
    const move = switchState(company.sessions.get(stuck))["pending"];
    assert(move["account_id"].get!long == spare.id.value && move["auto"]["from"] == "main");
    // The next turn is counted against where it is going, and a move already stuck is not made twice.
    assert(handovers.dispatchTarget(company.sessions.get(stuck)).account.get.name == "spare" && handovers.migrate(stuck, main.id, why).outcome == Outcome.skip);
    assert(company.db.get("SELECT summary FROM events WHERE type='session.migrated'")["summary"].get!string
        == "@dee's account main ran out (weekly limit used up). S-" ~ stuck.to!string ~ " moves to claude-opus-5-5 on spare at its next turn, keeping its history.");

    // A handover to another agent completes once its brief has reached the session that was to receive it.
    const eve = company.org.hire(Hire(handle: "eve", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const fay = company.org.hire(Hire(handle: "fay", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const giving = company.sessions.queue(eve, "Write the lexer"), taking = company.sessions.queue(fay, "Write the parser");
    const lexer = company.tickets.create(CreateTicket(by: manu, title: "Write the lexer", assignee: "eve"));
    handovers.requestLive(manu, "eve", "fay");
    handovers.give(giving, BRIEF);
    const brief = switchState(company.sessions.get(giving))["live_handover"]["event_id"].get!long;
    assert(handovers.completeLive().length == 0 && company.tickets.get(lexer).assignee_id.get == eve);
    // A notice of the moved ticket still waiting for the source goes on to the target; the source's own turn must be over.
    company.db.run("UPDATE notices SET delivered_at=? WHERE event_id=? AND staff_id=?", now(), brief, fay);
    company.db.run("UPDATE sessions SET status='running' WHERE id=?", giving);
    assert(handovers.completeLive().length == 0);
    company.db.run("UPDATE sessions SET status='idle' WHERE id=?", giving);
    const pending = company.db.get("SELECT COUNT(*) n FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND n.delivered_at IS NULL AND e.entity_type='ticket' AND e.entity_id=?", eve, lexer)["n"].get!long;
    const finished = handovers.completeLive();
    assert(finished == ["@eve handed over to @fay: T-" ~ lexer.to!string ~ ". S-" ~ giving.to!string ~ " closed and @eve retired."], finished.join("|"));
    const gone = company.org.staff(eve);
    assert(company.tickets.get(lexer).assignee_id.get == fay && company.sessions.get(giving).status == SessionStatus.done && gone.status == StaffStatus.retired && !gone.admin_retired_at.isNull
        && company.sessions.get(giving).summary.get == "Handed over to @fay (S-" ~ taking.to!string ~ ")." && !company.db.get("SELECT 1 FROM notices WHERE staff_id=? AND delivered_at IS NULL", eve).found);
    assert(company.db.get("SELECT COUNT(*) n FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND e.entity_type='ticket' AND e.entity_id=?", fay, lexer)["n"].get!long >= pending);
    const told = company.db.get("SELECT n.body FROM notices n JOIN events e ON e.id=n.event_id WHERE e.type='session.live_handover_completed' AND n.staff_id=?", fay)["body"].get!string;
    assert(told == finished[0] ~ " Workdirs of the moved tickets are granted from your next turn.", told);
    assert(handovers.completeLive().length == 0);

    // If the receiving session ends first, the source keeps everything.
    const gil = company.org.hire(Hire(handle: "gil", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const keeping = company.sessions.queue(gil, "Write the printer");
    handovers.requestLive(manu, "gil", "fay");
    handovers.give(keeping, BRIEF);
    company.db.run("UPDATE sessions SET status='done' WHERE id=?", taking);
    assert(handovers.completeLive().length == 0);
    assert(switchState(company.sessions.get(keeping))["live_handover"]["failure"].get!string == "@fay's receiving session S-" ~ taking.to!string ~ " ended before the handover completed."
        && company.org.staff(gil).status == StaffStatus.active);
}

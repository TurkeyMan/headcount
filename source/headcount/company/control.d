/// Directing a live session from outside it: typing into it, stopping its turn, changing its effort, model or account.
module headcount.company.control;

import std.algorithm : canFind, filter, map;
import std.array : array, join;
import std.conv : to;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.agent : Account, agentBackend, backendOf, MODEL_MOVED, ModelChange, noRuntimeReason, SafetyStop, WakeCause;
import headcount.db : DB, found, now;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.runtimes : Effort;
import headcount.company.sessions : providerStop, ProviderStop, Queue, switchState;
import headcount.company.types;

/// What a session runs with.
struct Execution
{
    string provider;
    Nullable!string model; /// null leaves it to the account
    Nullable!Account account;
}

/// What someone asked a session to move to: a model, an account, or both.
struct Target
{
    bool modelNamed; /// a model was asked for; otherwise the session keeps its own where it can
    Nullable!string model; /// when named: null is the account's own default
    Nullable!Account account;
    string provider; /// the provider the names imply; null when they imply none
    string described;

    /// The target as a session stores it until its next turn.
    Json stored() const
    {
        auto j = Json.emptyObject;
        if (modelNamed) j["model"] = model.isNull ? Json(null) : Json(model.get);
        if (!account.isNull) j["account_id"] = account.get.id.value;
        return j;
    }
}

/// The model and account a session is expected to be on, as its reader last saw them.
struct Seen
{
    Nullable!string model, account;
}

final class Control
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// A session named by "S-n", or an agent's live session named by their handle.
    Session named(string reference)
    {
        import std.regex : ctRegex, matchFirst;
        import std.string : strip;

        const r = reference.strip;
        if (!r.matchFirst(ctRegex!(`^@?[a-z][\w-]*$`, "i")).empty && r.matchFirst(ctRegex!(`^S-\d+$`, "i")).empty)
        {
            const handle = r.length && r[0] == '@' ? r[1 .. $] : r;
            auto live = company.sessions.active(company.org.staff(handle).id);
            if (live.isNull) fail("@" ~ handle ~ " has no live session.");
            return live.get;
        }
        return company.sessions.get(SessionId(parseId(r)));
    }

    // Who may change how a session runs: a person, the agent's managers, or the agent itself.
    package void mayDirect(StaffId by, const Session s)
    {
        const me = company.org.staff(by), who = company.org.staff(s.staff_id);
        if (me.kind == StaffKind.human || me.id == who.id || company.org.managersOf(who).canFind!(m => m.id == me.id)) return;
        fail("Only a human, @" ~ who.handle ~ " or their manager can change how S-" ~ s.id.to!string ~ " runs.");
    }

    private static bool live(const Session s) => s.status == SessionStatus.queued || s.status == SessionStatus.running || s.status == SessionStatus.idle;

    // The managers of a session's agent, other than the one acting.
    private StaffId[] managersBut(const Staff who, StaffId by) => company.org.managersOf(who).map!(m => m.id).filter!(id => id != by).array;

    /// What a session runs with: what it was started on, or for one still awaiting its first turn what its person's settings give.
    Execution execution(const Session s)
    {
        if (!s.runtime.isNull)
            return Execution(s.runtime.get, s.model, s.account_id.isNull ? Nullable!Account.init : Nullable!Account(company.accounts.get(s.account_id.get)));
        auto runtime = company.runtimes.resolve(company.org.staff(s.staff_id), s.position_id.isNull ? Nullable!Position.init : Nullable!Position(company.org.position(s.position_id.get)));
        return Execution(runtime.provider, runtime.model, runtime.account.isNull ? company.accounts.fallback() : runtime.account);
    }

    // ── typing into a session ──

    /**
     * A person types into an agent's live session, as if at its terminal. It reaches the agent at once, in the
     * turn it is running or as its next. A session that is not the agent's live one is refused: nothing would read it.
     */
    string input(StaffId by, SessionId id, string text)
    {
        import std.string : strip;

        return db.tx({
            const me = company.org.staff(by);
            if (me.kind != StaffKind.human) fail("Only humans can type into a session. Talk to the agent in a conversation instead.");
            const s = company.sessions.get(id), agent = company.org.staff(s.staff_id);
            const name = "S-" ~ s.id.to!string;
            auto current = company.sessions.active(agent.id);
            if (current.isNull || current.get.id != s.id)
                fail(name ~ " is " ~ cast(string) s.status ~ ", not live, so nothing would read this. Message @" ~ agent.handle ~ " in a conversation instead.");
            company.events.emit(Emit(type: "session.input", entity: company.refer(s.id), actor: by, urgent: true, notify: [agent.id],
                summary: "[@" ~ me.handle ~ ", typing in this session]\n" ~ text.strip, payload: Json(["text": Json(text)])));
            return agent.status == StaffStatus.paused ? "Queued for " ~ name ~ ": @" ~ agent.handle ~ " is paused, so it is delivered when they are resumed."
                : "Sent to " ~ name ~ " (@" ~ agent.handle ~ ").";
        });
    }

    // ── after a provider's safety stop ──

    /// The provider's safeguards stopped a session. Nothing runs in it until a person lets it go on.
    package(headcount) void stoppedByProvider(SessionId id, const SafetyStop stop)
    {
        const s = company.sessions.get(id);
        auto state = switchState(s);
        auto kept = Json(["provider": Json(agentBackend(s.runtime.get("claude")).maker), "kind": Json(stop.kind), "message": Json(stop.message), "at": Json(now())]);
        if (stop.link.length) kept["link"] = stop.link;
        // What was written before the stop does not answer it.
        kept["after"] = db.get("SELECT coalesce(MAX(id),0) AS last FROM notices")["last"];
        if (!s.ticket_id.isNull) kept["doing"] = "T-" ~ s.ticket_id.get.to!string ~ " " ~ company.tickets.get(s.ticket_id.get).title;
        state["provider_stop"] = kept;
        store(id, state);
    }

    /// Lift a provider's safety stop: the session is queued to go on, told of the stop ahead of what was waiting for it.
    package(headcount) void letGoOn(SessionId id)
    {
        db.tx({
            const s = company.sessions.get(id), stop = providerStop(s);
            if (stop.isNull) return;
            auto state = switchState(s);
            state.remove("provider_stop");
            store(id, state);
            const waiting = s.prompt.get("");
            if (waiting.length) db.run("UPDATE sessions SET prompt=NULL WHERE id=?", id);
            company.sessions.queue(s.staff_id, resumed(stop.get.provider) ~ (waiting.length ? "\n\n" ~ waiting : ""), Queue(wake: [WakeCause.requeue]));
        });
    }

    private static string resumed(string provider)
    {
        return provider ~ "'s safeguards stopped your last turn. That can be a false alarm, and a person has let you go on. "
            ~ "Check where your ticket, conversations and any changes stand, then carry on. Never reword or disguise anything to get it past a safeguard: "
            ~ "if you think it will be stopped again, tell the person what you need instead.";
    }

    /**
     * A person lets a session go on from where it stands: one that its provider's safeguards stopped, or its agent's
     * last one when that failed. Its conversation, ticket and messages are kept. It goes on with the model and account
     * it had, unless others are named. Returns what to tell them.
     */
    string carryOn(StaffId by, SessionId id, Nullable!string model = Nullable!string.init, Nullable!string account = Nullable!string.init, Nullable!string effort = Nullable!string.init)
    {
        return db.tx({
            const me = company.org.staff(by), s = company.sessions.get(id), who = company.org.staff(s.staff_id);
            const name = "S-" ~ id.to!string, at = "@" ~ who.handle;
            if (me.kind != StaffKind.human) fail("Only a person can let " ~ name ~ " go on.");
            if (who.status == StaffStatus.retired) fail(at ~ " is retired, so " ~ name ~ " cannot go on.");
            const stop = providerStop(s);
            if (live(s))
            {
                if (stop.isNull) fail(name ~ " is not stopped.");
                letGoOn(id);
            }
            else
            {
                if (s.status != SessionStatus.failed) fail(name ~ " has ended. Message " ~ at ~ " to start a new session.");
                auto later = db.get("SELECT id FROM sessions WHERE staff_id=? AND id>? AND import_ancestor=0 ORDER BY id DESC LIMIT 1", who.id, id);
                if (later.found) fail(at ~ " has gone on in S-" ~ later["id"].to!string ~ " since.");
                if (!s.sdk_session_id.get("").length) fail(name ~ " never got as far as a conversation to go on with. Message " ~ at ~ " to start a new session.");
                const waiting = s.prompt.get("");
                company.workers.keepThreads(id);
                db.run("UPDATE sessions SET status='idle', prompt=NULL, ended_at=NULL, end_requested=0, error=NULL, home_removed_at=NULL, updated_at=? WHERE id=?", now(), id);
                company.sessions.queue(who.id, (stop.isNull ? "Your session had failed (" ~ s.error.get("no reason was kept") ~ "), and a person has let you go on. "
                        ~ "Check where your ticket, conversations and any changes stand, then carry on." : resumed(stop.get.provider))
                    ~ (s.home_removed_at.isNull ? "" : " Your home folder was removed after the session failed and is empty now: what was in it alone is gone.")
                    ~ (waiting.length ? "\n\n" ~ waiting : ""), Queue(wake: [WakeCause.requeue]));
            }
            company.events.emit(Emit(type: "session.continued", entity: company.refer(id), actor: by, notify: managersBut(who, by),
                summary: "@" ~ me.handle ~ " let " ~ name ~ " (" ~ at ~ ") go on"));
            if (!model.isNull || !account.isNull) return requestSwitch(by, name, model, account, effort);
            return name ~ " goes on with its next turn.";
        });
    }

    // ── stopping a turn ──

    /**
     * Stop the turn a session is running. The host aborts the runtime and the session goes idle: the turn is not
     * retried and the agent is not paused, so the session carries on with its next message. `expectedTurns` is
     * the count of finished turns the caller saw, so that a request made of one turn does not stop the next.
     */
    string interrupt(StaffId by, string reference, Nullable!long expectedTurns = Nullable!long.init)
    {
        return db.tx({
            const s = named(reference);
            const name = "S-" ~ s.id.to!string;
            mayDirect(by, s);
            if (s.status != SessionStatus.running) fail(name ~ " is " ~ cast(string) s.status ~ "; only a running turn can be stopped.");
            if (s.end_requested) fail("The session is already ending.");
            if (!expectedTurns.isNull && expectedTurns.get != s.turns) fail("That turn has already ended.");
            if (!s.interrupt_by.isNull) return name ~ "'s turn is already being stopped.";
            db.run("UPDATE sessions SET interrupt_by=? WHERE id=?", by, s.id);
            const who = company.org.staff(s.staff_id), me = company.org.staff(by);
            company.events.emit(Emit(type: "session.interrupt_requested", entity: company.refer(s.id), actor: by, notify: managersBut(who, by),
                summary: "@" ~ me.handle ~ " asked to stop " ~ name ~ "'s (@" ~ who.handle ~ ") turn in progress"));
            return "Stopping " ~ name ~ "'s turn. The session goes idle and carries on from there with the next message.";
        });
    }

    // ── effort ──

    /// Set the effort a live session reasons at from its next turn; null clears what was set on the session. Returns the effort it now runs at.
    Effort setEffort(StaffId by, string reference, Nullable!string effort, Nullable!Seen expected = Nullable!Seen.init)
    {
        return db.tx({
            const s = named(reference);
            const name = "S-" ~ s.id.to!string;
            mayDirect(by, s);
            if (!live(s)) fail(name ~ " is " ~ cast(string) s.status ~ "; only a live session can change effort.");
            const state = switchState(s);
            if (state["pending"].type == Json.Type.object) fail(name ~ " already has a pending model swap. Set effort on the new model after the swap applies.");
            auto runs = execution(s);
            if (!expected.isNull)
            {
                const account = s.account_id.isNull ? Nullable!string.init : Nullable!string(runs.account.get.name);
                if (expected.get.model != s.model || expected.get.account != account) fail(name ~ " changed model or account. Refresh its details and retry.");
            }
            company.runtimes.checkEffort(runs.account, runs.model, effort, runs.provider, state["backend_default"].type == Json.Type.bool_ && state["backend_default"].get!bool);
            db.run("UPDATE sessions SET effort=? WHERE id=?", effort, s.id);
            return company.sessions.effort(company.sessions.get(s.id));
        });
    }

    // ── moving to another model or account ──

    /**
     * What a model and an account, either of them optional, name as a target. "default" or an empty model is the
     * account's own default. A model is tied to a provider by the catalogue of the account named, else by the
     * catalogues of all accounts, else by its name; one that cannot be tied needs the account named.
     */
    Target target(Nullable!string model, Nullable!string account)
    {
        Target t;
        if (account.get("").length)
        {
            t.account = company.accounts.get(account.get);
            if (auto why = noRuntimeReason(t.account.get)) fail("Account " ~ t.account.get.name ~ " cannot run agent sessions: " ~ why ~ ".");
        }
        if (!model.isNull)
        {
            t.modelNamed = true;
            if (model.get.length && model.get != "default") t.model = model.get;
        }
        string known;
        if (!t.model.isNull)
        {
            const m = t.model.get;
            if (!t.account.isNull && backendOf(t.account.get).catalogueKeyed)
            {
                if (!company.accounts.offers(t.account.get, m)) fail(m ~ " is not a model " ~ t.account.get.name ~ " offers.");
                known = t.account.get.provider;
            }
            else known = company.accounts.providerOf(m, !t.account.isNull);
            if (!t.account.isNull && known.length && t.account.get.provider != known) fail(m ~ " is not a " ~ t.account.get.provider ~ " model.");
            if (t.account.isNull && !known.length) fail("The provider for " ~ m ~ " is unknown; name an account explicitly.");
        }
        t.provider = t.account.isNull ? known : t.account.get.provider;
        string[] words;
        if (t.modelNamed) words ~= t.model.isNull ? "the account default model" : t.model.get;
        if (!t.account.isNull) words ~= "on " ~ t.account.get.name;
        t.described = words.length ? words.join(" ") : "the same model";
        return t;
    }

    /**
     * What a session would run with once moved to a target, checked against what it runs with now. A model
     * named without an account must be of the session's own provider; an account named must be enabled and able
     * to run sessions. Moving to an account of another provider, the session takes that account's default model.
     */
    Execution resolve(const Session s, bool modelNamed, Nullable!string model, Nullable!AccountId accountId)
    {
        const source = execution(s);
        auto explicit = accountId.isNull ? Nullable!Account.init : Nullable!Account(company.accounts.get(accountId.get));
        const requested = target(modelNamed ? Nullable!string(model.get("default")) : Nullable!string.init, explicit.isNull ? Nullable!string.init : Nullable!string(explicit.get.name));
        if (modelNamed && !model.isNull && explicit.isNull && requested.provider.length && requested.provider != source.provider)
            fail(model.get ~ " is not a " ~ source.provider ~ " model. To move S-" ~ s.id.to!string ~ " to " ~ requested.provider ~ ", name a " ~ requested.provider ~ " account too.");
        // Naming a disabled account is refused. A session already on one may still change model in place.
        if (!explicit.isNull) company.accounts.usable(explicit.get.id);
        Nullable!Account account = explicit;
        if (account.isNull && !source.account.isNull) account = Nullable!Account(cast(Account) source.account.get);
        if (account.isNull && s.runtime.isNull) account = company.accounts.fallback();
        const provider = account.isNull ? source.provider : company.accounts.runtimeOf(account);
        Nullable!string chosen = modelNamed ? model : provider == source.provider ? source.model : Nullable!string.init;
        if (!account.isNull && company.accounts.splitsQuota(account.get) && (chosen.isNull || (!modelNamed && !company.accounts.offers(account.get, chosen.get))))
            chosen = company.accounts.defaultModel(account.get);
        const resolved = target(Nullable!string(chosen.get("default")), account.isNull ? Nullable!string.init : Nullable!string(account.get.name));
        if (resolved.provider.length && resolved.provider != provider) fail(chosen.get("") ~ " is not a " ~ provider ~ " model.");
        return Execution(provider, chosen, account);
    }

    // Whether a session moved to a target keeps its backend's own session: the same provider, on accounts that are one sign-in.
    private bool keepsNative(const Session s, const Execution to)
    {
        if (s.runtime.isNull || s.runtime.get != to.provider || s.account_id.isNull || to.account.isNull) return false;
        const from = company.accounts.get(s.account_id.get);
        const key = backendOf(from).sharedSignIn(from);
        return key.length && key == backendOf(to.account.get).sharedSignIn(to.account.get);
    }

    // Why a session cannot be moved to a target, or null. One whose history must be read from its record needs a record to read.
    package string swapRefusal(const Session s, const Execution to)
    {
        // A turn in progress can still write the record before the move applies; the host looks again then.
        if (s.runtime.isNull || !agentBackend(s.runtime.get).historyInPrompt || s.sdk_session_id.isNull || s.status == SessionStatus.running || keepsNative(s, to)) return null;
        return company.records.hasHistory(s.id.value, s.sdk_session_id.get) ? null
            : "this " ~ agentBackend(s.runtime.get).label ~ " session has no recorded history to carry over; use session_handover to continue from a brief";
    }

    package void store(SessionId id, Json state)
    {
        db.run("UPDATE sessions SET switch_json=? WHERE id=?", state.length ? Nullable!string(state.toString) : Nullable!string.init, id);
    }

    /**
     * Refuse a session whose account, backend and model do not belong together. Nothing is put in their place:
     * what a session runs with is never changed behind it.
     */
    void checkExecution(const Session s)
    {
        auto account = s.account_id.isNull ? company.accounts.fallback() : Nullable!Account(company.accounts.get(s.account_id.get));
        const provider = s.runtime.isNull ? execution(s).provider : s.runtime.get;
        const name = "S-" ~ s.id.to!string;
        if (!account.isNull && account.get.provider != provider) fail(name ~ " uses " ~ provider ~ ", but account " ~ account.get.name ~ " belongs to " ~ account.get.provider ~ ".");
        if (!account.isNull && !account.get.parent_account_id.isNull && s.model.isNull && !s.import_pending)
            fail("Choose a model for " ~ account.get.name ~ " or refresh its catalogue before starting.");
        const named = target(Nullable!string(s.model.get("default")), account.isNull ? Nullable!string.init : Nullable!string(account.get.name));
        if (named.provider.length && named.provider != provider) fail(s.model.get("") ~ " is not a " ~ provider ~ " model.");
    }

    /**
     * A session is resumed only in the profile its last turn ran in. When its account now signs in from another,
     * a backend that keeps its sessions there cannot resume it: the session continues in a new one of the
     * backend's, given its recorded history. Returns what the agent is told, or null when nothing had to change.
     */
    string rebindProfile(SessionId id)
    {
        import headcount.agent : nativeProfile;

        const s = company.sessions.get(id);
        if (s.account_id.isNull || s.native_profile.isNull || s.sdk_session_id.isNull || s.import_pending) return null;
        const account = company.accounts.get(s.account_id.get);
        if (nativeProfile(account) == s.native_profile.get) return null;
        const provider = s.runtime.get("claude");
        const backend = agentBackend(provider);
        // A backend resumed from the record finds its history wherever it runs.
        if (!backend.historyInPrompt && !backend.sessionTiedToAccount) return null;
        const native = s.sdk_session_id.get;
        db.tx({
            auto state = switchState(s);
            if (backend.historyInPrompt)
            {
                db.run("UPDATE sessions SET sdk_session_id=NULL, usage_mark=NULL WHERE id=?", id);
                if (company.records.history(id.value, native).length) state["seed"] = Json(["from_nid": Json(native), "mode": Json("translated")]);
            }
            else
            {
                db.run("UPDATE sessions SET sdk_session_id=NULL WHERE id=?", id);
                state["seed"] = Json(["from_nid": Json(native), "mode": Json("raw")]);
            }
            store(id, state);
        });
        static Json orNull(string v) => v.length ? Json(v) : Json(null);
        company.records.mark(id.value, Json(["type": Json("switch"), "mode": Json("profile"),
            "from": Json(["runtime": Json(provider), "model": orNull(s.model.get("")), "account": Json(account.name), "nid": Json(native)]),
            "to": Json(["runtime": Json(provider), "model": orNull(s.model.get("")), "account": Json(account.name)])]).toString);
        return "[Account " ~ account.name ~ " now signs in from a different profile than your session ran in, so your session continues in a new native session there. "
            ~ "Your history came with it; check the state of anything you were in the middle of before carrying on.]";
    }

    /// What applying a move did.
    static struct Moved
    {
        string note; /// what the agent is told with its turn; empty when nothing had run yet and there is nothing to tell
        string line; /// for the session's log; empty likewise
    }

    /// Whether a move waits on a session for its next turn.
    bool moveWaits(const Session s) => switchState(s)["pending"].type == Json.Type.object;

    /**
     * Apply the move waiting on a session, before its turn. `home` is where it runs. Null when none waits.
     *
     * A session that has not run yet simply starts on the target. One that stays with its backend keeps its
     * history as it is, unless the backend's sessions can be read only by the account that ran them: then the
     * new account is given the recorded items. Across backends the history is carried over as text, written out
     * as a session of the new backend where that can be done, and given with the first prompt where it cannot.
     * Throws when the move cannot be made; the session is then as it was, with the move still waiting.
     */
    Nullable!Moved applyPending(SessionId id, string home)
    {
        const s = company.sessions.get(id);
        auto state = switchState(s);
        const p = state["pending"];
        if (p.type != Json.Type.object) return Nullable!Moved.init;
        if (s.import_pending) throw new Exception("Finish importing the native session before changing its model or account.");
        static bool has(Json v) => v.type != Json.Type.undefined && v.type != Json.Type.null_;

        const fromProvider = s.runtime.get("claude");
        const fromAccount = s.account_id.isNull ? Nullable!Account.init : Nullable!Account(company.accounts.get(s.account_id.get));
        const named = p["model"].type != Json.Type.undefined;
        const to = resolve(s, named, p["model"].type == Json.Type.string ? Nullable!string(p["model"].get!string) : Nullable!string.init,
            p["account_id"].type == Json.Type.int_ ? Nullable!AccountId(AccountId(p["account_id"].get!long)) : Nullable!AccountId.init);
        const native = s.sdk_session_id.get("");
        const seeded = state["seed"].type == Json.Type.object && state["seed"]["from_nid"].type == Json.Type.string ? state["seed"]["from_nid"].get!string : "";
        const historyOf = native.length ? native : seeded;
        const sameAccount = !to.account.isNull && !s.account_id.isNull && to.account.get.id == s.account_id.get;
        const by = p["by"].type == Json.Type.int_ ? StaffId(p["by"].get!long) : StaffId.init;
        const automatic = has(p["auto"]);

        static string say(string provider, Nullable!string model, const Nullable!Account account)
            => model.get("its default model") ~ " (" ~ provider ~ (account.isNull ? "" : ", account " ~ account.get.name) ~ ")";

        // The session's columns and what is left of the move are written together.
        void set(bool backend, Nullable!(Nullable!string) session, bool freshUsage, Nullable!Json seed)
        {
            db.tx({
                db.run("UPDATE sessions SET model=?, account_id=?, effort=?, runtime=CASE WHEN ? THEN ? ELSE runtime END, "
                    ~ "sdk_session_id=CASE WHEN ? THEN ? ELSE sdk_session_id END, usage_mark=CASE WHEN ? THEN NULL ELSE usage_mark END WHERE id=?",
                    to.model, to.account.isNull ? Nullable!AccountId.init : Nullable!AccountId(to.account.get.id),
                    p["effort"].type == Json.Type.string ? Nullable!string(p["effort"].get!string) : Nullable!string.init,
                    backend ? 1 : 0, to.provider, session.isNull ? 0 : 1, session.isNull ? Nullable!string.init : session.get, freshUsage ? 1 : 0, id);
                // A move asked for replaces the person's own pair, so the session no longer waits on that pair's account.
                auto next = state.clone;
                next.remove("pending");
                next.remove("explicit");
                if (named || to.model != s.model) next.remove("moved");
                const ownDefault = named && p["model"].type == Json.Type.null_ ? Json(true) : !named && sameAccount ? state["backend_default"] : Json.undefined;
                if (has(ownDefault)) next["backend_default"] = ownDefault;
                else next.remove("backend_default");
                if (!seed.isNull)
                {
                    if (has(seed.get)) next["seed"] = seed.get;
                    else next.remove("seed");
                }
                store(id, next);
            });
        }

        const keep = Nullable!(Nullable!string).init;
        const none = Nullable!Json.init;
        if (!historyOf.length)
        {
            // Nothing has run yet: it runs on the target from the start.
            set(true, keep, false, none);
            return Nullable!Moved(Moved.init);
        }
        const from = say(fromProvider, s.model, fromAccount), dest = say(to.provider, to.model, to.account);
        const backend = agentBackend(to.provider);
        string note, mode;
        if (!native.length && to.provider == fromProvider)
        {
            // Another model or account of the same backend can use the history still waiting to be given.
            set(false, keep, false, none);
            note = "[Your session now runs on " ~ dest ~ ".]";
            mode = "retarget";
        }
        else if (native.length && to.provider == fromProvider && (!backend.historyInPrompt || keepsNative(s, to)))
        {
            if (backend.sessionTiedToAccount && !sameAccount)
                set(false, Nullable!(Nullable!string)(Nullable!string.init), false, Nullable!Json(Json(["from_nid": Json(native), "mode": Json("raw")])));
            else
            {
                set(false, keep, false, none);
                // Carried to another account, the backend's session now belongs to that account's profile.
                if (!to.account.isNull && !s.native_profile.isNull && !sameAccount)
                {
                    import headcount.agent : nativeProfile;

                    db.run("UPDATE sessions SET native_profile=? WHERE id=?", nativeProfile(to.account.get), id);
                }
            }
            note = "[Your session was moved from " ~ from ~ " to " ~ dest ~ ". Your full history came with it.]";
            mode = "resume";
        }
        else
        {
            // A target that never took its history has none of its own: it is translated from the original again.
            auto history = company.records.history(id.value, historyOf, true, true);
            if (!history.length)
                throw new Exception(native.length && agentBackend(fromProvider).historyInPrompt
                    ? "this " ~ agentBackend(fromProvider).label ~ " session has no recorded history to carry over; use session_handover to continue from a brief"
                    : "the record holds no history for native session " ~ historyOf);
            auto written = backend.written(history, home, to.model.get(""));
            if (written.session.length)
            {
                company.records.addEntries(id.value, to.provider, written.session, written.entries);
                set(true, Nullable!(Nullable!string)(Nullable!string(written.session)), true, Nullable!Json(Json(null)));
            }
            else set(true, Nullable!(Nullable!string)(Nullable!string.init), true, Nullable!Json(Json(["from_nid": Json(historyOf), "mode": Json("translated")])));
            note = "[Your session was moved from " ~ from ~ " to " ~ dest ~ ". Your earlier history was carried over as text: past tool calls and results are written out, "
                ~ "your earlier reasoning did not carry over, and your tools may be named differently now. Check the state of anything you were in the middle of before carrying on.]";
            mode = "translated";
        }
        if (automatic)
            note = "[Host] Your account " ~ p["auto"]["from"].get!string ~ " ran out of quota (" ~ p["auto"]["reason"].get!string
                ~ "), and your role moves waiting work to another account. " ~ note;
        static Json orNull(string v) => v.length ? Json(v) : Json(null);
        auto mark = Json(["type": Json("switch"), "mode": Json(mode),
            "from": Json(["runtime": Json(fromProvider), "model": orNull(s.model.get("")), "account": orNull(fromAccount.isNull ? "" : fromAccount.get.name), "nid": orNull(native)]),
            "to": Json(["runtime": Json(to.provider), "model": orNull(to.model.get("")), "account": orNull(to.account.isNull ? "" : to.account.get.name)]),
            "by": by ? Json(by.value) : Json(null)]);
        if (automatic) mark["auto"] = p["auto"];
        company.records.mark(id.value, mark.toString);
        const who = company.org.staff(s.staff_id);
        company.events.emit(Emit(type: "session.switched", entity: company.refer(id), actor: by, notify: company.org.managersOf(who).map!(m => m.id).filter!(m => m != by).array,
            summary: "S-" ~ id.to!string ~ " (@" ~ who.handle ~ ") moved from " ~ from ~ " to " ~ dest ~ (mode == "translated" ? " (history translated)" : "")
                ~ (automatic ? " because " ~ p["auto"]["from"].get!string ~ " ran out" : "")));
        return Nullable!Moved(Moved(note, "SWITCHED " ~ from ~ " → " ~ dest ~ " (" ~ mode ~ ")"));
    }

    /**
     * A backend's client put another model in the place of the one it was asked for. A change that is to last
     * becomes the session's own model: its next turn would otherwise ask for the first again, and undo it. It
     * stays until someone asks for another. Returns the change as the session's record is to show it, or
     * undefined when the session was on that model already.
     */
    Json movedByClient(SessionId id, const ModelChange c)
    {
        static Json orNull(string v) => v.length ? Json(v) : Json(null);
        auto change = Json.undefined;
        db.tx({
            const s = company.sessions.get(id);
            const from = c.from.length ? c.from : s.model.get("");
            if (!c.to.length || c.to == from || (c.lasts && c.to == s.model.get(""))) return;
            const by = s.runtime.get("claude"), maker = agentBackend(by).maker;
            string why;
            switch (c.reason)
            {
            case "safeguards": why = maker ~ "'s safeguards flagged a request"; break;
            case "credits": why = from ~ " needs usage credits"; break;
            case "overload": why = from ~ " was overloaded"; break;
            case "error": why = from ~ " was failing"; break;
            case "not_found": why = from ~ " is not available"; break;
            case "no_access": why = "the account may not use " ~ from; break;
            default: why = maker ~ " gave no reason";
            }
            const said = c.lasts ? "Moved from " ~ from ~ " to " ~ c.to ~ ": " ~ why ~ "."
                : "This turn moved from " ~ from ~ " to " ~ c.to ~ ": " ~ why ~ ". The next one asks for " ~ from ~ " again.";
            change = Json(["from": orNull(from), "to": Json(c.to), "by": Json(by), "reason": Json(c.reason), "text": Json(said), "detail": orNull(c.detail), "at": Json(now())]);
            const who = company.org.staff(s.staff_id);
            if (c.lasts)
            {
                auto state = switchState(s);
                state["moved"] = change.clone;
                state.remove("backend_default");
                db.run("UPDATE sessions SET model=? WHERE id=?", c.to, id);
                store(id, state);
            }
            company.events.emit(Emit(type: "session.model_moved", entity: company.refer(id), actor: who.id, notify: c.lasts ? company.org.managersOf(who).map!(m => m.id).array : null,
                summary: "S-" ~ id.to!string ~ " (@" ~ who.handle ~ "): " ~ said));
            change["type"] = MODEL_MOVED;
            change["nid"] = orNull(s.sdk_session_id.get(""));
            change["before"] = orNull(c.before);
            change["session"] = "S-" ~ id.to!string;
            change["lasts"] = c.lasts ? "session" : "turn";
        });
        return change;
    }

    /// A move that could not be made is dropped, and whoever asked for it and the agent's managers are told; the session carries on as it was.
    void moveFailed(SessionId id, string why)
    {
        db.tx({
            const s = company.sessions.get(id);
            auto state = switchState(s);
            const asked = state["pending"].type == Json.Type.object && state["pending"]["by"].type == Json.Type.int_ ? StaffId(state["pending"]["by"].get!long) : StaffId.init;
            state.remove("pending");
            store(id, state);
            const who = company.org.staff(s.staff_id);
            auto people = company.org.managersOf(who).map!(m => m.id).array;
            if (asked && !people.canFind(asked)) people ~= asked;
            company.events.emit(Emit(type: "session.switch_failed", entity: company.refer(id), urgent: true, notify: people,
                summary: "S-" ~ id.to!string ~ " (@" ~ who.handle ~ ") could not switch and carries on as it was: " ~ why));
        });
    }

    /// Ask a live session to move to another model or account when its next turn starts. Its history goes with it.
    string requestSwitch(StaffId by, string reference, Nullable!string model, Nullable!string account, Nullable!string effort = Nullable!string.init)
    {
        return db.tx({
            const s = named(reference);
            const name = "S-" ~ s.id.to!string;
            mayDirect(by, s);
            if (!live(s)) fail(name ~ " is " ~ cast(string) s.status ~ "; only a live session can switch.");
            if (model.isNull && !account.get("").length) fail("Name a model, an account, or both.");
            const t = target(model, account);
            const to = resolve(s, t.modelNamed, t.model, t.account.isNull ? Nullable!AccountId.init : Nullable!AccountId(t.account.get.id));
            if (auto refused = swapRefusal(s, to)) fail(refused);
            company.runtimes.checkEffort(to.account, to.model, effort, to.provider, t.modelNamed && t.model.isNull);
            auto state = switchState(s);
            const source = execution(s);
            const hadPending = state["pending"].type == Json.Type.object;
            dropHandover(s, state, by); // the newer request replaces a handover still waiting for its brief
            // Asking for exactly what the session runs now, while a move waits, means "stay as you are": the move is dropped.
            const sameAccount = (to.account.isNull ? AccountId.init : to.account.get.id) == (source.account.isNull ? AccountId.init : source.account.get.id);
            if (hadPending && to.provider == source.provider && sameAccount && to.model == source.model && effort == s.effort)
                return name ~ " already runs on " ~ t.described ~ ". " ~ dropPending(by, company.sessions.get(s.id));
            auto pending = t.stored();
            pending["effort"] = effort.isNull ? Json(null) : Json(effort.get);
            pending["by"] = by.value;
            pending["at"] = now();
            state["pending"] = pending;
            store(s.id, state);
            const who = company.org.staff(s.staff_id), me = company.org.staff(by);
            company.events.emit(Emit(type: "session.switch_requested", entity: company.refer(s.id), actor: by, notify: managersBut(who, by),
                summary: "@" ~ me.handle ~ " asked " ~ name ~ " (@" ~ who.handle ~ ") to switch to " ~ t.described));
            // Moved by a person, one that a safety stop holds goes on there.
            if (me.kind == StaffKind.human) letGoOn(s.id);
            const backend = agentBackend(to.provider);
            const context = !s.sdk_session_id.isNull && keepsNative(s, to) ? "It resumes the same " ~ backend.label ~ " session with its conversation context."
                : backend.historyInPrompt ? "Earlier history is carried into the first prompt. Older exchanges may need to be read from the record."
                : "Its history goes with it. The first turn on the new model may need to read that history uncached.";
            return name ~ " switches to " ~ t.described ~ " when its next turn starts" ~ (s.status == SessionStatus.running ? " (the turn in progress finishes first)" : "") ~ ". " ~ context;
        });
    }

    /// Withdraw a move that has not applied yet, or a handover still waiting for its brief, so the session carries on as it is.
    string cancelSwitch(StaffId by, string reference)
    {
        return db.tx({
            const s = named(reference);
            const name = "S-" ~ s.id.to!string;
            mayDirect(by, s);
            if (!live(s)) fail(name ~ " is " ~ cast(string) s.status ~ "; only a live session has a swap to cancel.");
            auto state = switchState(s);
            const pending = state["pending"].type == Json.Type.object;
            if (!pending && state["handover"].type != Json.Type.object) fail(name ~ " has no pending model swap or handover to cancel.");
            string[] said;
            if (auto handover = dropHandover(s, state, by)) said ~= handover;
            if (pending) said ~= dropPending(by, company.sessions.get(s.id));
            return said.join(" ");
        });
    }

    // Withdraw a handover still waiting for its brief, with the prompt that asked for it. The state is updated in place and stored.
    package string dropHandover(const Session s, ref Json state, StaffId by)
    {
        const asked = state["handover"];
        if (asked.type != Json.Type.object) return null;
        state.remove("handover");
        store(s.id, state);
        const who = company.org.staff(s.staff_id), me = company.org.staff(by);
        const name = "S-" ~ s.id.to!string;
        const withdrawn = withdrawAsk(s.id, asked["ask"].type == Json.Type.string ? asked["ask"].get!string : null);
        // The agent may be writing the brief now.
        if (!withdrawn && s.status == SessionStatus.running && who.id != by)
            company.sessions.queue(who.id, "[Handover cancelled by @" ~ me.handle ~ "] Do not call handover_give. Carry on with your work in this session.", Queue(wake: [WakeCause.handover]));
        company.events.emit(Emit(type: "session.handover_cancelled", entity: company.refer(s.id), actor: by, notify: managersBut(who, by),
            summary: "@" ~ me.handle ~ " cancelled " ~ name ~ "'s (@" ~ who.handle ~ ") handover"));
        return "Cancelled " ~ name ~ "'s handover; it carries on in this session.";
    }

    // Take a request for a brief back out of what a session is waiting to read. True if it was still there.
    package bool withdrawAsk(SessionId id, string ask)
    {
        import std.regex : ctRegex, replaceAll;
        import std.string : indexOf, strip;

        const s = company.sessions.get(id);
        if (!ask.length || s.prompt.get("").indexOf(ask) < 0) return false;
        const at = s.prompt.get.indexOf(ask);
        const rest = (s.prompt.get[0 .. at] ~ s.prompt.get[at + ask.length .. $]).replaceAll(ctRegex!`\n{3,}`, "\n\n").strip;
        // Queued for nothing but the request, the session goes back to idle.
        const status = !rest.length && s.status == SessionStatus.queued && !s.sdk_session_id.isNull ? SessionStatus.idle : s.status;
        db.run("UPDATE sessions SET prompt=?, status=? WHERE id=?", rest.length ? Nullable!string(rest) : Nullable!string.init, cast(string) status, id);
        return true;
    }

    private string dropPending(StaffId by, const Session s)
    {
        auto state = switchState(s);
        const p = state["pending"];
        state.remove("pending");
        store(s.id, state);
        const who = company.org.staff(s.staff_id), me = company.org.staff(by);
        const name = "S-" ~ s.id.to!string;
        const onAccount = p["account_id"].type == Json.Type.int_;
        string[] words;
        if (p["model"].type == Json.Type.null_) words ~= "the account default model";
        else if (p["model"].type == Json.Type.string) words ~= p["model"].get!string;
        else if (onAccount) words ~= "the same model";
        if (onAccount) words ~= "on " ~ company.accounts.get(AccountId(p["account_id"].get!long)).name;
        const to = words.join(" ");
        company.events.emit(Emit(type: "session.switch_cancelled", entity: company.refer(s.id), actor: by, notify: managersBut(who, by),
            summary: "@" ~ me.handle ~ " cancelled " ~ name ~ "'s (@" ~ who.handle ~ ") pending swap to " ~ to));
        const again = p["auto"].type == Json.Type.bool_ && p["auto"].get!bool
            ? " Its role moved it off an exhausted account; while that account stays out, the role may queue a move again." : "";
        return "Cancelled " ~ name ~ "'s pending swap to " ~ to ~ "; its next turn runs on the model and account it uses now." ~ again;
    }
}

unittest
{
    import core.time : hours;
    import std.algorithm : startsWith;
    import std.datetime.systime : Clock;
    import std.datetime.timezone : UTC;
    import std.exception : collectExceptionMsg;

    import headcount.agent : AccountKind, Model, Turnlet, UsageReading, UsageWindow, WEEK_MS;
    import headcount.company : testCompany, testPosition;
    import headcount.company.accounts : AccountSpec;
    import headcount.company.org : Hire;
    import headcount.db : timestamp;

    auto company = testCompany();
    scope (exit) company.close();
    company.accounts.hostAccount = "";
    const at = Clock.currTime(UTC());
    UsageReading seen;
    seen.ok = true;
    seen.checked_at = at.timestamp;
    Model opus = {id: "claude-opus-5-5", effort_levels: ["low", "high"]}, sonnet = {id: "claude-sonnet-5-5", effort_levels: ["low"]};
    seen.models = [opus, sonnet];
    seen.windows = [UsageWindow(Nullable!string("claude:seven_day"), Nullable!long(WEEK_MS), "Weekly", Nullable!double(20), Nullable!string((at + 1.hours).timestamp))];
    foreach (name; ["main", "spare"])
    {
        AccountSpec spec = {name: name, provider: "claude", kind: AccountKind.profile, value: "C:/profiles/" ~ name};
        company.accounts.setUsage(company.accounts.define(spec).id, seen);
    }
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu", account: "main", model: "claude-opus-5-5")).id;
    const bea = company.org.hire(Hire(handle: "bea", kind: StaffKind.agent, position: "coder", manager: "manu", account: "main", model: "claude-opus-5-5")).id;
    const id = company.sessions.queue(ada, "Write the store");
    const name = "S-" ~ id.to!string;
    auto session() => company.sessions.get(id);
    assert(company.control.named("ada").id == id && company.control.named("@ada").id == id && company.control.named(name).id == id);
    assert(collectExceptionMsg(company.control.named("bea")) == "@bea has no live session.");
    const runs = company.control.execution(session());
    assert(runs.provider == "claude" && runs.model.get == "claude-opus-5-5" && runs.account.get.name == "main");

    // Typing: a person only, and only into the agent's live session.
    assert(collectExceptionMsg(company.control.input(bea, id, "hi")) == "Only humans can type into a session. Talk to the agent in a conversation instead.");
    assert(company.control.input(manu, id, " Look at the locks ") == "Sent to " ~ name ~ " (@ada).");
    assert(company.db.get("SELECT summary FROM events WHERE type='session.input'")["summary"] == "[@manu, typing in this session]\nLook at the locks");

    // Stopping: a running turn only, by those who may direct the session, and once.
    assert(collectExceptionMsg(company.control.interrupt(manu, "ada")) == name ~ " is queued; only a running turn can be stopped.");
    company.db.run("UPDATE sessions SET status='running', sdk_session_id='native-1' WHERE id=?", id);
    assert(collectExceptionMsg(company.control.interrupt(bea, "ada")) == "Only a human, @ada or their manager can change how " ~ name ~ " runs.");
    assert(collectExceptionMsg(company.control.interrupt(manu, "ada", Nullable!long(3))) == "That turn has already ended.");
    assert(company.control.interrupt(ada, name, Nullable!long(0)) == "Stopping " ~ name ~ "'s turn. The session goes idle and carries on from there with the next message.");
    assert(company.control.interrupt(manu, name) == name ~ "'s turn is already being stopped." && session().interrupt_by.get == ada);

    // Effort: one the model reports, checked against what the caller last saw.
    assert(collectExceptionMsg(company.control.setEffort(manu, "ada", Nullable!string("max"))) == `Effort "max" is not reported for claude-opus-5-5 on main.`);
    assert(collectExceptionMsg(company.control.setEffort(manu, "ada", Nullable!string("high"), Nullable!Seen(Seen(Nullable!string("other"), Nullable!string("main")))))
        == name ~ " changed model or account. Refresh its details and retry.");
    assert(company.control.setEffort(manu, "ada", Nullable!string("high"), Nullable!Seen(Seen(Nullable!string("claude-opus-5-5"), Nullable!string("main")))).value.get == "high");
    assert(company.control.setEffort(ada, "ada", Nullable!string.init).value.isNull && session().effort.isNull);

    // Moving: the target is checked now and applied by the host at the next turn.
    import headcount.company.presence : ModelWaiting;

    alias S = Nullable!string;
    auto inUse() => company.presence.of(company.org.staff(ada)).model.get;
    assert(collectExceptionMsg(company.control.requestSwitch(manu, "ada", S.init, S.init)) == "Name a model, an account, or both.");
    assert(collectExceptionMsg(company.control.requestSwitch(manu, "ada", S("mystery-9"), S.init)) == "The provider for mystery-9 is unknown; name an account explicitly.");
    assert(collectExceptionMsg(company.control.requestSwitch(manu, "ada", S("claude-sonnet-5-5"), S.init, S("high"))) == `Effort "high" is not reported for claude-sonnet-5-5 on main.`);
    assert(inUse.name.get == "claude-opus-5-5" && inUse.pending.isNull);
    assert(company.control.requestSwitch(manu, "ada", S("claude-sonnet-5-5"), S("spare"), S("low")) == name
        ~ " switches to claude-sonnet-5-5 on spare when its next turn starts (the turn in progress finishes first). Its history goes with it. The first turn on the new model may need to read that history uncached.");
    auto pending = switchState(session())["pending"];
    assert(pending["model"] == "claude-sonnet-5-5" && pending["account_id"] == company.accounts.get("spare").id.value && pending["effort"] == "low" && pending["by"] == manu.value);
    // The team list tells what the next turn runs on, beside what the session runs on now, while the switch waits.
    assert(inUse.name.get == "claude-opus-5-5" && inUse.pending.get == ModelWaiting(S("claude-sonnet-5-5"), S("claude"), S("spare"), S("low")));
    assert(collectExceptionMsg(company.control.setEffort(manu, "ada", S("low"))) == name ~ " already has a pending model swap. Set effort on the new model after the swap applies.");

    // Asking for what the session runs now withdraws the move; so does cancelling.
    assert(company.control.requestSwitch(manu, "ada", S("claude-opus-5-5"), S("main")) == name ~ " already runs on claude-opus-5-5 on main. Cancelled " ~ name
        ~ "'s pending swap to claude-sonnet-5-5 on spare; its next turn runs on the model and account it uses now.");
    assert(switchState(session())["pending"].type == Json.Type.undefined && inUse.pending.isNull);
    // Moved to another account alone, it keeps its model there.
    company.control.requestSwitch(manu, "ada", S.init, S("spare"));
    assert(inUse.pending.get == ModelWaiting(S("claude-opus-5-5"), S("claude"), S("spare"), S.init));
    company.control.cancelSwitch(manu, "ada");
    assert(company.control.requestSwitch(ada, "ada", S("default"), S.init).startsWith(name ~ " switches to the account default model when its next turn starts"));
    assert(company.control.cancelSwitch(manu, "ada") == "Cancelled " ~ name ~ "'s pending swap to the account default model; its next turn runs on the model and account it uses now.");
    assert(collectExceptionMsg(company.control.cancelSwitch(manu, "ada")) == name ~ " has no pending model swap or handover to cancel.");
    assert(company.db.get("SELECT COUNT(*) n FROM events WHERE type='session.switch_cancelled'")["n"] == 3);

    // A move is applied before the session's next turn. Within one backend whose sessions any account can read, the history stays as it is.
    import std.file : exists, rmdirRecurse, tempDir;
    import std.path : buildPath;
    import headcount.company.context : CompanyContext;

    const root = buildPath(tempDir, "headcount-control-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    company.db.context = new CompanyContext(root, "main");
    assert(company.control.applyPending(id, "C:/home").isNull && !company.control.moveWaits(session()));
    company.control.requestSwitch(manu, "ada", S("claude-sonnet-5-5"), S("spare"), S("low"));
    assert(company.control.moveWaits(session()));
    auto moved = company.control.applyPending(id, "C:/home").get;
    assert(moved.note == "[Your session was moved from claude-opus-5-5 (claude, account main) to claude-sonnet-5-5 (claude, account spare). Your full history came with it.]"
        && moved.line == "SWITCHED claude-opus-5-5 (claude, account main) → claude-sonnet-5-5 (claude, account spare) (resume)");
    assert(session().model.get == "claude-sonnet-5-5" && session().account_id.get == company.accounts.get("spare").id && session().effort.get == "low"
        && session().sdk_session_id.get == "native-1" && !company.control.moveWaits(session()));
    assert(inUse.name.get == "claude-sonnet-5-5" && inUse.pending.isNull);
    assert(company.db.get("SELECT COUNT(*) n FROM events WHERE type='session.switched'")["n"] == 1 && company.records.lines(id.value)[$ - 1].src == "harness");
    // A switch that needs the history from the record waits while the turn may still write it. Nothing is said to wait once the turn has ended without, for the host will refuse it.
    AccountSpec google = {name: "google", provider: "gemini", kind: AccountKind.machine};
    const carried = SessionId(company.db.insert("INSERT INTO sessions (staff_id,status,runtime,model,account_id,sdk_session_id,created_at,updated_at) VALUES (?,'running','gemini','gemini-4-pro',?,'g-1',?,?)",
        bea, company.accounts.define(google).id, now(), now()));
    auto theirs() => company.presence.of(company.org.staff(bea)).model.get;
    company.control.requestSwitch(manu, "bea", S("claude-sonnet-5-5"), S("main"));
    assert(theirs.name.get == "gemini-4-pro" && theirs.pending.get.name.get == "claude-sonnet-5-5" && theirs.pending.get.account.get == "main");
    company.db.run("UPDATE sessions SET status='idle' WHERE id=?", carried);
    assert(theirs.name.get == "gemini-4-pro" && theirs.pending.isNull && company.control.moveWaits(company.sessions.get(carried)));
    assert(company.handovers.dispatchTarget(company.sessions.get(carried)).account.get.name == "main");
    company.records.addGemini(carried.value, "g-1", [Turnlet.said("user", "Read the notes")]);
    assert(theirs.pending.get.name.get == "claude-sonnet-5-5");
    // A client that moves a session by itself: the session stays there, and says so until another model is asked for.
    import headcount.company.sessions : modelMove;

    const flagged = ModelChange("claude-sonnet-5-5", "claude-opus-4-8", "safeguards", "Flagged.", true);
    auto change = company.control.movedByClient(id, flagged);
    assert(change["text"] == "Moved from claude-sonnet-5-5 to claude-opus-4-8: Anthropic's safeguards flagged a request." && change["lasts"] == "session" && change["nid"] == "native-1");
    const move = modelMove(session()).get;
    assert(session().model.get == "claude-opus-4-8" && move.from == "claude-sonnet-5-5" && move.by == "claude" && move.reason == "safeguards" && move.detail.get == "Flagged." && move.session == name);
    assert(company.control.movedByClient(id, flagged).type == Json.Type.undefined && company.db.get("SELECT COUNT(*) n FROM events WHERE type='session.model_moved'")["n"] == 1);
    assert(company.sessions.view(session()).model_moved.get == move && company.presence.of(company.org.staff(ada)).model_moved.get == move);
    // One for the turn alone is told, and leaves the session's model and what is said of it.
    change = company.control.movedByClient(id, ModelChange("claude-opus-4-8", "claude-sonnet-5-5", "overload"));
    assert(change["lasts"] == "turn" && change["text"] == "This turn moved from claude-opus-4-8 to claude-sonnet-5-5: claude-opus-4-8 was overloaded. The next one asks for claude-opus-4-8 again.");
    assert(session().model.get == "claude-opus-4-8" && modelMove(session()).get == move);
    // Another account on the same model leaves it; asking for a model ends it, unless that is withdrawn.
    company.control.requestSwitch(manu, "ada", S.init, S("main"));
    assert(modelMove(session()).get == move);
    company.control.applyPending(id, "C:/home");
    assert(session().account_id.get == company.accounts.get("main").id && modelMove(session()).get == move);
    company.control.requestSwitch(manu, "ada", S("claude-sonnet-5-5"), S("spare"));
    assert(modelMove(session()).isNull);
    company.control.cancelSwitch(manu, "ada");
    assert(modelMove(session()).get == move);
    company.control.requestSwitch(manu, "ada", S("claude-sonnet-5-5"), S("spare"));
    company.control.applyPending(id, "C:/home");
    assert(modelMove(session()).isNull && session().model.get == "claude-sonnet-5-5");

    import std.algorithm : endsWith;
    import headcount.company.presence : Doing;

    // Stopped by the provider's safeguards: an agent may ask for another model, but only a person lets it go on.
    company.db.run("UPDATE sessions SET status='idle', prompt='Waiting.' WHERE id=?", id);
    const stop = SafetyStop("cyber", "Flagged.", "https://example.org/why", true);
    company.control.stoppedByProvider(id, stop);
    assert(providerStop(session()).get.provider == "Anthropic" && company.sessions.view(session()).provider_stop.get.link.get == "https://example.org/why");
    const shown = company.presence.of(company.org.staff(ada));
    assert(shown.state == Doing.flagged && shown.provider_stop.get.message == "Flagged.");
    assert(collectExceptionMsg(company.control.carryOn(ada, id)) == "Only a person can let " ~ name ~ " go on.");
    company.control.requestSwitch(ada, "ada", S("claude-opus-5-5"), S("main"));
    assert(!providerStop(session()).isNull && session().status == SessionStatus.idle);
    company.control.cancelSwitch(ada, "ada");
    assert(company.control.carryOn(manu, id) == name ~ " goes on with its next turn.");
    assert(providerStop(session()).isNull && session().status == SessionStatus.queued && session().prompt.get.startsWith("Anthropic's safeguards stopped your last turn.")
        && session().prompt.get.endsWith("\n\nWaiting."));
    assert(collectExceptionMsg(company.control.carryOn(manu, id)) == name ~ " is not stopped.");
    // Another model chosen by a person lets it go on there.
    company.control.stoppedByProvider(id, stop);
    company.control.requestSwitch(manu, "ada", S("claude-opus-5-5"), S("main"));
    assert(providerStop(session()).isNull && session().status == SessionStatus.queued && company.control.moveWaits(session()));
    company.control.cancelSwitch(manu, "ada");
    // One that failed on such a stop, as they once did, can go on too, unless its agent has a newer session.
    company.db.run("UPDATE sessions SET status='failed', prompt='Waiting.', ended_at=?, home_removed_at=?, error='This content was flagged for possible cybersecurity risk.' WHERE id=?", now(), now(), id);
    assert(company.presence.of(company.org.staff(ada)).state == Doing.flagged && providerStop(session()).get.kind == "other");
    // Not once its agent has had another session since, however that ended.
    foreach (ended; ["done", "failed"])
    {
        const since = company.db.insert("INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,?,?,?)", ada, ended, now(), now());
        assert(collectExceptionMsg(company.control.carryOn(manu, id)) == "@ada has gone on in S-" ~ since.to!string ~ " since.");
        company.db.run("DELETE FROM sessions WHERE id=?", since);
    }
    company.control.carryOn(manu, id, S("claude-opus-5-5"), S("main"));
    assert(switchState(session())["pending"]["model"] == "claude-opus-5-5");
    company.control.cancelSwitch(manu, "ada");
    assert(session().status == SessionStatus.queued && session().ended_at.isNull && session().error.isNull && session().prompt.get.canFind("home folder was removed") && session().prompt.get.endsWith("Waiting."));
    company.db.run("UPDATE sessions SET prompt=NULL WHERE id=?", id);

    // One that cannot be made is dropped, and the session carries on as it was.
    company.control.setEffort(manu, "ada", S("low"));
    company.control.requestSwitch(manu, "ada", S("claude-opus-5-5"), S("main"), S("high"));
    assert(inUse.name.get == "claude-sonnet-5-5" && inUse.pending.get == ModelWaiting(S("claude-opus-5-5"), S("claude"), S("main"), S("high")));
    company.control.moveFailed(id, "No.");
    assert(!company.control.moveWaits(session()) && inUse.pending.isNull && inUse.name.get == "claude-sonnet-5-5"
        && session().account_id.get == company.accounts.get("spare").id && session().effort.get == "low"
        && company.db.get("SELECT summary FROM events WHERE type='session.switch_failed'")["summary"] == name ~ " (@ada) could not switch and carries on as it was: No.");
}

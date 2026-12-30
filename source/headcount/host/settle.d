/**
 * Settling a turn that has ended.
 *
 * Whatever the backend reports, the session must come out of it in a state the next pass can act on, and
 * nothing the turn was given may be lost. So the order is fixed. First it is worked out what of the turn's
 * input never reached the model and must be given again. Then the spend goes on the ledger, whatever
 * becomes of the session. Then one decision is made and applied in one transaction, with the notices the
 * turn had claimed. Only then are people told.
 *
 * Preferring to give something twice over losing it is deliberate: an agent can see that it has read a
 * message before; it cannot see one it never got.
 */
module headcount.host.settle;

import core.time : minutes;
import std.algorithm : canFind, filter, map;
import std.array : array, join;
import std.conv : to;
import std.datetime.systime : Clock, SysTime;
import std.datetime.timezone : UTC;
import std.format : format;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.agent : Account, agentBackend, mergeWake, parseWake, QuotaHold, Totals, turnSpend, TurnSpend, WakeCause;
import headcount.agent.selection : freshReading;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.runtimes : RoleAccountUnavailable;
import headcount.company.sessions : Queue, switchState;
import headcount.company.types;
import headcount.db : DB, now, parseTime, timestamp;
import headcount.host.claim : Claim;
import headcount.host.dispatch : outageDelay;
import headcount.host.turn;

/// What the host knows of how a turn was stopped, beside what its backend reported.
struct Stopped
{
    bool hostStopping; /// the host is standing down
    bool forPause; /// the host stopped the turn for a pause
    bool asked; /// the agent was asked to pause before anything was stopped
    string interruptedBy; /// the handle of whoever asked for the turn to be stopped; empty for nobody
    bool carried; /// the turn's own prompt is already among the unanswered, because no backend ever saw it
    bool promptReceived; /// the backend said it took the prompt in
    string promptPlace; /// where the prompt stands in the record, for a backend that does not say when it took it; null when unknown
}

/// What settling did, for the caller to act on once the transaction is over.
struct Settled
{
    Decision decision;
    double cost = 0;
    Nullable!long ledger; /// its row there; null when that could not be written
    string home; /// the home to remove, when the session ended and nothing holds it
}

final class Settle
{
    private Company company;
    private DB db;
    private void delegate(string) log;
    private void delegate(SessionId, string) note;

    /// Told when an account ran into a limit, so that a fresh reading of its usage is taken soon.
    void delegate(const Account) limited;

    this(Company company, void delegate(string) log, void delegate(SessionId, string) note)
    {
        this.company = company;
        db = company.db;
        this.log = log;
        this.note = note;
    }

    // How many tries in a row an outage has cost a session.
    private long outageAttempts(SessionId session)
    {
        long attempts;
        foreach (e; db.all("SELECT type FROM events WHERE entity_type='session' AND entity_id=? AND type IN ('session.held','session.retried','session.recovered') ORDER BY id DESC", session))
        {
            if (e["type"] == "session.recovered") break;
            ++attempts;
        }
        return attempts;
    }

    /**
     * Hold an account that ran into a limit: until the reset the backend named, or for a quarter of an hour
     * when it named none, which a reading of its usage may then extend. Everyone is told the first time.
     */
    void hold(const Account a, Limit limit, const Staff me, SysTime at = Clock.currTime(UTC()))
    {
        const current = company.accounts.get(a.id);
        auto holds = company.accounts.holds(current, at);
        const reset = parseTime(limit.until);
        const provisional = reset.isNull || reset.get <= at;
        const until = timestamp(provisional ? at + 15.minutes : reset.get);
        QuotaHold.Quota quota = {since: at.toUnixTime!long * 1000 + at.fracSecs.total!"msecs", provisional: provisional};
        if (!limit.windowKnown && a.provider != "claude")
        {
            auto fresh = freshReading(current, at);
            if (!fresh.isNull) quota.keys = fresh.get.exhaustedKeys(at);
        }
        else if (limit.window.length) quota.keys = [limit.window];
        else quota.unclassified = true;
        const first = !holds.length;
        company.accounts.setHolds(a.id, holds ~ QuotaHold(until, limit.reason, Nullable!(QuotaHold.Quota)(quota)));
        if (limited !is null)
        {
            try limited(current);
            catch (Exception e) log("[host] " ~ a.name ~ ": could not act on its limit: " ~ e.msg);
        }
        if (!first) return;
        log("[host] " ~ a.name ~ ": usage limit reached (" ~ limit.reason ~ "); holding affected sessions until " ~ until);
        StaffId[] people;
        foreach (row; db.all("SELECT id FROM staff WHERE kind='human' AND status='active'")) people ~= StaffId(row["id"].get!long);
        company.events.emit(Emit(type: "account.limited", entity: company.refer(a.id), actor: me.id, urgent: true, notify: people,
            summary: "The " ~ a.name ~ " account reached a usage limit (" ~ limit.reason ~ "). Affected sessions wait until " ~ until ~ " and resume by themselves."));
    }

    /**
     * Settle one turn. `chats` are those the turn was charged with as it ran: its prompt's and those of
     * what was put into it since.
     */
    Settled settle(SessionId id, const Staff me, Claim claim, Outcome o, Stopped stopped, const ConversationId[] chats)
    {
        alias Kind = Decision.Kind;
        const name = "S-" ~ id.to!string, tag = "[" ~ name ~ " @" ~ me.handle ~ "] ";
        Settled result;
        Session row() => company.sessions.get(id);
        bool resumable() => row().sdk_session_id.get("").length != 0;

        // A raw limit is recognised before a stop replaces the backend's error.
        if (o.error.length && !o.limited && isLimitError(o.error))
        {
            import std.regex : ctRegex, replaceFirst;

            o.limited = true;
            const reason = o.error.replaceFirst(ctRegex!(`^.*?(you'?ve hit|usage limit|rate limit)`, "i"), "$1");
            o.limit.reason = reason[0 .. reason.length > 160 ? 160 : $];
        }
        // What was put into the turn and not answered is kept apart: a stop someone asked for keeps only that.
        const steers = o.unanswered.dup;
        const steerChats = o.unansweredChats.dup;
        const duringStop = stopped.hostStopping && o.error.length != 0;
        // It was asked to pause and ended the turn itself: it stands paused, and carries on when the pause is over.
        if (stopped.asked && !o.error.length && !o.limited && !row().end_requested && (stopped.forPause || stopped.hostStopping))
        {
            o.complied = true;
            o.error = ABORTED;
        }
        if (stopped.hostStopping && !row().end_requested)
        {
            o.error = ABORTED;
            o.restarting = true;
        }
        if (stopped.forPause && o.error == ABORTED) o.paused = true;
        // A stop someone asked for discards the input in hand, even before the backend had started.
        if (stopped.interruptedBy.length && !row().end_requested)
        {
            o.interrupted = true;
            o.error = ABORTED;
            o.limited = false;
            o.paused = false;
        }

        bool carried = stopped.carried;
        const dispatch = claim.dispatch.length ? claim.dispatch : "Continue.";
        void carry(string text, bool first)
        {
            o.unanswered = first ? [text] ~ o.unanswered : o.unanswered ~ text;
            o.unansweredChats = first ? claim.chats ~ o.unansweredChats : o.unansweredChats ~ claim.chats;
            carried = true;
        }

        // A stop by the host before the backend had a session to resume would lose what the turn was given: its prompt was cleared when it began.
        if (!o.interrupted && !carried && o.error == ABORTED && claim.dispatch.length && (duringStop || !resumable())) carry(claim.dispatch, true);
        if (o.limited)
        {
            try
            {
                const now_ = row();
                if (!now_.account_id.isNull) hold(company.accounts.get(now_.account_id.get), o.limit, me);
                // The turn never got going: what it was given must not be lost.
                if (!carried && (o.limit.initialUnanswered || !resumable())) carry(claim.prompt, true);
            }
            catch (Exception e) log(tag ~ "could not pause the account: " ~ e.msg);
        }
        if (!o.interrupted && claim.firstPromptState == 1 && !carried && o.error.length && !resumable()) carry(claim.prompt, true);
        // A backend that refused the history it was being given also missed the prompt in hand: both are tried again.
        const state = switchState(row());
        const awaitingSeed = state["seed"].type != Json.Type.undefined && state["seed"].type != Json.Type.null_;
        if (!o.interrupted && !carried && o.error.length && awaitingSeed) carry(dispatch, true);
        if (!o.stop.isNull && !o.interrupted && !carried && !resumable()) carry(dispatch, true);
        // A saved session does not prove that the model read its input.
        if (!carried && o.transient && o.error != ABORTED && !o.limited) carry(dispatch, false);
        const firstPromptState = claim.firstPromptState == 1 && !carried ? 2 : claim.firstPromptState;

        // Messages the turn never answered go on to the next turn with their chats, which are then not charged
        // to this one, unless this turn also handled something else of theirs.
        ConversationId[] handled = o.answeredChats.dup;
        if (resumable()) handled ~= claim.chats;
        const charged = chats.filter!(c => !o.unansweredChats.canFind(c) || handled.canFind(c)).array;

        // The spend goes on the ledger whatever becomes of the session. A failure here is said and changes nothing else.
        try
        {
            auto current = row();
            if (o.model.length) current.model = o.model;
            auto mark = Totals.read(current.usage_mark.get(""));
            TurnSpend spent = o.totals.isNull ? o.spend : turnSpend(o.totals, mark, current.cost_usd);
            result.cost = spent.cost_usd.get(0);
            long written;
            db.tx({
                db.run("UPDATE sessions SET usage_mark=?, cost_usd=cost_usd+? WHERE id=?", mark.isNull ? Nullable!string.init : Nullable!string(mark.get.stored), result.cost, id);
                written = company.spend.record(current, spent, charged, claim.startedAt, claim.wake, o.cache);
            });
            result.ledger = written;
        }
        catch (Exception e) log(tag ~ "could not record the turn's spend: " ~ e.msg);

        string interruptedBy = stopped.interruptedBy;
        Decision decide(Outcome outcome, const Session s)
        {
            // A stop asked for while the host was standing down still counts as a stop asked for.
            if (outcome.restarting && !outcome.interrupted && !s.interrupt_by.isNull && !s.end_requested)
            {
                interruptedBy = company.org.staff(s.interrupt_by.get).handle;
                Outcome only = {unanswered: steers.dup, interrupted: true};
                return afterTurn(only, before(s));
            }
            return afterTurn(outcome, before(s), s.error.get("").length ? outageAttempts(id) : 0, awaitingSeed);
        }

        Decision decision;
        ConversationId[] nextChats;
        string nextWake;
        // What is left queued takes its chats and causes with it: those queued meanwhile, and those of what was carried over.
        void travel(const Session s)
        {
            nextChats = null;
            nextWake = "[]";
            if (!decision.prompt.length) return;
            try
                foreach (c; parseJsonString(s.prompt_convs.length ? s.prompt_convs : "[]")) nextChats ~= ConversationId(c.to!long);
            catch (Exception) {}
            foreach (c; decision.kind == Kind.interrupted ? steerChats : o.unansweredChats)
                if (!nextChats.canFind(c)) nextChats ~= c;
            WakeCause[] why;
            if (decision.prompt != s.prompt.get(""))
            {
                why = [o.paused ? WakeCause.pauseResume : WakeCause.requeue];
                if (carried && decision.kind != Kind.interrupted) why ~= claim.wake;
            }
            nextWake = mergeWake(s.prompt.get("").length ? parseWake(s.prompt_wake) : null, why);
        }

        void apply(const Session s, bool counted)
        {
            const stamp = now();
            const ended = decision.status == SessionStatus.failed || (!counted && decision.status == SessionStatus.done);
            // A session that is to finish stays running until it is closed, which is done as its own step.
            const status = counted && decision.kind == Kind.finish ? SessionStatus.running : decision.status;
            db.run("UPDATE sessions SET active_prompt=NULL, status=?, prompt=?, prompt_convs=?, prompt_wake=?, first_prompt_state=?, error=?, pause_now=0, interrupt_by=NULL, "
                ~ "turns=turns+?, updated_at=?, ended_at=CASE WHEN ? THEN ? ELSE ended_at END WHERE id=?",
                cast(string) status, decision.prompt.length ? Nullable!string(decision.prompt) : Nullable!string.init,
                Json(nextChats.map!(c => Json(c.value)).array).toString, nextWake, decision.kind == Kind.interrupted ? 2 : firstPromptState,
                decision.error.length ? Nullable!string(decision.error) : Nullable!string.init, counted ? 1 : 0, stamp, ended ? 1 : 0, stamp, id);
            // Receipt follows the text. A prompt that was not handed back was taken, unless a stop discarded it, and then
            // its notices leave the session. Messages put into the turn that the backend never took ride in the prompt
            // left queued, and wait on it.
            if (decision.kind == Kind.interrupted && !stopped.promptReceived)
            {
                foreach (n; claim.notices) db.run("UPDATE notices SET carried_session=NULL WHERE id=? AND received_at IS NULL", n);
            }
            else if (!carried && !stopped.promptReceived) company.events.receive(claim.notices, id, stopped.promptPlace);
            if (decision.prompt.length) db.run("UPDATE notices SET carried_session=? WHERE claimed_session=? AND received_at IS NULL", id, id);
            if (decision.kind == Kind.stopped) company.control.stoppedByProvider(id, o.stop.get);
            db.run("UPDATE notices SET delivered_at=?, read_at=?, claimed_session=NULL WHERE claimed_session=?", stamp, stamp, id);
            // An agent in a standing role is never left without a session: what a failed one was holding goes to its successor.
            if (decision.kind == Kind.fail && decision.prompt.length && company.org.seatsOf(me.id).canFind!(p => p.kind == PositionKind.standing))
            {
                try
                {
                    Queue opts = {conversations: nextChats.dup, wake: parseWake(nextWake) ~ WakeCause.requeue};
                    const successor = company.sessions.queue(me.id, decision.prompt, opts);
                    company.events.moveCarried(id, successor); // what the prompt carries waits on the session that now holds it
                    if (firstPromptState == 1) db.run("UPDATE sessions SET first_prompt_state=1 WHERE id=?", successor);
                }
                catch (RoleAccountUnavailable e)
                {
                    // No session was made; the failed one keeps what it was holding.
                    log(tag ~ "could not queue a successor: " ~ e.msg);
                }
            }
            // The history of tries is written with the state it explains.
            const held = decision.kind == Kind.hold, retried = decision.kind == Kind.retry;
            if ((held || retried) && !s.error.get("").length && outageAttempts(id))
                company.events.emit(Emit(type: "session.recovered", entity: company.refer(id), actor: me.id,
                    summary: name ~ " previous runtime error had recovered before this turn"));
            const type = held ? "session.held" : retried ? "session.retried" : !o.error.length && s.error.get("").length ? "session.recovered" : null;
            if (type.length)
                company.events.emit(Emit(type: type, entity: company.refer(id), actor: me.id,
                    summary: name ~ " (@" ~ me.handle ~ ") " ~ (held ? "held after runtime outage" : retried ? "retrying runtime error" : "recovered")
                        ~ (decision.error.length ? ": " ~ decision.error : "")));
        }

        bool decided;
        try
        {
            Session s;
            db.tx({
                s = row();
                decision = decide(o, s);
                decided = true;
                travel(s);
                apply(s, true);
            });
            result.decision = decision;
            const error = decision.error;
            if (decision.kind != Kind.interrupted && o.unanswered.length) note(id, "REQUEUED " ~ o.unanswered.length.to!string ~ " steered message(s) the turn never answered");
            final switch (decision.kind)
            {
            case Kind.interrupted:
                note(id, "TOOL Turn interrupted by @" ~ interruptedBy);
                log(tag ~ "stopped mid-turn on request; idle");
                break;
            case Kind.requeue:
                if (!o.paused) break;
                note(id, "PAUSED mid-turn; requeued to carry on when resumed");
                log(tag ~ "paused mid-turn; waits for resume");
                break;
            case Kind.retry:
                note(id, "RETRY after error: " ~ error);
                log(tag ~ "error, resuming once: " ~ error);
                break;
            case Kind.hold:
                note(id, "HELD after runtime outage: " ~ error);
                log(tag ~ "held after outage; retry in " ~ outageDelay(id, outageAttempts(id)).total!"msecs".to!string ~ "ms: " ~ error);
                break;
            case Kind.limited:
                note(id, "HELD the account reached its usage limit: " ~ o.limit.reason);
                log(tag ~ "held: account at its usage limit");
                break;
            case Kind.stopped:
                const maker = agentBackend(s.runtime.get("claude")).maker, stop = o.stop.get;
                auto told = company.org.managersOf(me).map!(m => m.id).array;
                const person = company.org.nearestHuman(me);
                if (!person.isNull && !told.canFind(person.get.id)) told ~= person.get.id;
                company.events.emit(Emit(type: "session.stopped", entity: company.refer(id), actor: me.id, urgent: true, notify: told,
                    summary: name ~ " (@" ~ me.handle ~ (s.ticket_id.isNull ? "" : ", T-" ~ s.ticket_id.get.to!string) ~ ") was stopped by " ~ maker
                        ~ "'s safeguards, which can be a false alarm. It keeps its work and its messages, and waits for a person to let it try again, move it to another model or write to it. "
                        ~ maker ~ " said: " ~ stop.message));
                if (!s.ticket_id.isNull)
                {
                    const line = "Session " ~ name ~ " was stopped by " ~ maker ~ "'s safeguards and waits for a person: " ~ stop.message;
                    company.tickets.note(s.ticket_id.get, me.id, line.jsLength > 240 ? line.jsSlice(240) : line);
                }
                note(id, "STOPPED by " ~ maker ~ "'s safeguards (" ~ stop.kind ~ "): " ~ stop.message);
                log(tag ~ "stopped by " ~ maker ~ "'s safeguards; waits for a person: " ~ stop.message);
                break;
            case Kind.fail:
                const on = s.ticket_id.isNull ? "" : ", T-" ~ s.ticket_id.get.to!string;
                company.events.emit(Emit(type: "session.failed", entity: company.refer(id), actor: me.id, urgent: true,
                    notify: company.org.managersOf(me).map!(m => m.id).array, summary: name ~ " (@" ~ me.handle ~ on ~ ") failed: " ~ error));
                if (!s.ticket_id.isNull)
                {
                    const said = "Session " ~ name ~ " failed: " ~ error;
                    company.tickets.note(s.ticket_id.get, me.id, said[0 .. said.length > 240 ? 240 : $]);
                }
                log(tag ~ "FAILED: " ~ error);
                break;
            case Kind.finish:
                result.home = finish(row());
                log(tag ~ "ended: " ~ s.summary.get(""));
                break;
            case Kind.idle:
                log(tag ~ cast(string) decision.status ~ (result.cost ? format(" ($%.3f)", result.cost) : ""));
                break;
            }
        }
        catch (Exception e)
        {
            log(tag ~ "bookkeeping after the turn failed: " ~ e.msg);
            // The same decision is applied again if the session was never moved on. With none reached, its state cannot
            // be trusted to decide on: the session fails, keeping what was waiting for it.
            try
            {
                const current = row();
                if (current.status == SessionStatus.running)
                    db.tx({
                        if (!decided)
                        {
                            Outcome failed = o;
                            if (!failed.error.length) failed.error = "bookkeeping after the turn failed";
                            failed.notRetryable = true;
                            decision = decide(failed, current);
                        }
                        travel(current);
                        apply(current, false);
                    });
                result.decision = decision;
            }
            catch (Exception) {}
        }
        return result;
    }

    private static Before before(const Session s) => Before(s.prompt.get(""), s.error.get(""), s.sdk_session_id.get("").length != 0, s.end_requested != 0);

    /**
     * Close a session whose turn was its last. Returns its home when that may be removed now. A retired worker's
     * last session keeps its home for a while, so that a revival can carry on in it; the sweep takes it later.
     */
    string finish(const Session s, string summary = null)
    {
        return db.tx({
            const current = company.sessions.get(s.id);
            if (current.status != s.status || (s.status == SessionStatus.idle && current.updated_at != s.updated_at)) return cast(string) null;
            company.sessions.close(current.id, summary);
            return company.workers.held(company.sessions.get(current.id)) ? null : current.home_dir.get("");
        });
    }
}

unittest
{
    import headcount.agent : AccountKind, UsageReading;
    import headcount.company : testCompany, testPosition;
    import headcount.company.accounts : AccountSpec;
    import headcount.company.org : Hire;

    alias Kind = Decision.Kind;
    auto company = testCompany();
    scope (exit) company.close();
    company.accounts.hostAccount = "";
    AccountSpec spec = {name: "main", provider: "claude", kind: AccountKind.profile, value: "C:/profiles/main"};
    const main = company.accounts.define(spec).id;
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const ada = company.org.staff(company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id);
    string[] said;
    auto settle = new Settle(company, (line) { said ~= line; }, (session, line) { said ~= line; });

    // A session in the middle of a turn, as the claim leaves it.
    SessionId running(string native = "n-1", string queuedSince = null)
    {
        return SessionId(company.db.insert("INSERT INTO sessions (staff_id,status,sdk_session_id,prompt,runtime,model,account_id,active_prompt,created_at,updated_at) "
            ~ "VALUES (?,'running',?,?,'claude','claude-opus-5-5',?,?,?,?)", ada.id, native.length ? Nullable!string(native) : Nullable!string.init,
            queuedSince.length ? Nullable!string(queuedSince) : Nullable!string.init, main, `{"text":"Count the rows.","convs":[]}`, now(), now()));
    }

    Claim claim = {prompt: "Count the rows.", dispatch: "Count the rows.", wake: [WakeCause.start], startedAt: now()};
    Nullable!Totals totals(double cost) => Nullable!Totals(Totals(Nullable!double(cost), Nullable!long(100), Nullable!long(10), Nullable!long(0), Nullable!long(0)));

    // A turn that finished leaves the session idle, one turn on, with its spend on the ledger.
    const first = running();
    auto done = settle.settle(first, ada, claim, Outcome(totals: totals(0.5)), Stopped.init, null);
    auto s = company.sessions.get(first);
    assert(done.decision.kind == Kind.idle && done.cost == 0.5 && s.status == SessionStatus.idle && s.turns == 1 && s.active_prompt.isNull && s.cost_usd == 0.5);
    auto line = company.db.get("SELECT cost_usd, tokens_in, wake, model FROM ledger WHERE session_id=?", first);
    assert(line["cost_usd"].to!double == 0.5 && line["tokens_in"] == 100 && line["wake"] == `["start"]` && line["model"] == "claude-opus-5-5");
    // The next turn is charged the rise, not the total.
    company.db.run("UPDATE sessions SET status='running' WHERE id=?", first);
    assert(settle.settle(first, ada, claim, Outcome(totals: totals(0.75)), Stopped.init, null).cost == 0.25);

    // Something queued meanwhile, or put into the turn and never answered, makes it the next turn, the unanswered first.
    const second = running("n-2", "A later message.");
    settle.settle(second, ada, claim, Outcome(unanswered: ["An earlier one."]), Stopped.init, null);
    s = company.sessions.get(second);
    assert(s.status == SessionStatus.queued && s.prompt.get == "An earlier one.\n\nA later message." && s.prompt_wake.canFind("requeue"));

    // An error in a session that can be resumed is tried once more; the second in a row fails it and its managers are told.
    const third = running("n-3");
    assert(settle.settle(third, ada, claim, Outcome(error: "boom"), Stopped.init, null).decision.kind == Kind.retry);
    s = company.sessions.get(third);
    assert(s.status == SessionStatus.queued && s.error.get == "boom" && company.db.get("SELECT 1 FROM events WHERE type='session.retried' AND entity_id=?", third).type != Json.Type.undefined);
    company.db.run("UPDATE sessions SET status='running' WHERE id=?", third);
    assert(settle.settle(third, ada, claim, Outcome(error: "boom"), Stopped.init, null).decision.kind == Kind.fail);
    s = company.sessions.get(third);
    assert(s.status == SessionStatus.failed && !s.ended_at.isNull);
    assert(company.db.get("SELECT summary FROM events WHERE type='session.failed'")["summary"] == "S-" ~ third.to!string ~ " (@ada) failed: boom");

    // The provider's safeguards stop it: it stays live and idle, says so, and the person it answers to is told.
    import headcount.agent : SafetyStop;
    import headcount.company.sessions : providerStop;

    const flagged = running("n-3b", "Later.");
    Outcome refused = {error: "Flagged.", stop: Nullable!SafetyStop(SafetyStop("cyber", "Flagged.", "https://example.org/why", true))};
    assert(settle.settle(flagged, ada, claim, refused, Stopped.init, null).decision.kind == Kind.stopped);
    s = company.sessions.get(flagged);
    const why = providerStop(s).get;
    assert(s.status == SessionStatus.idle && s.ended_at.isNull && s.prompt.get == "Later." && why.provider == "Anthropic" && why.kind == "cyber" && why.message == "Flagged." && why.link.get == "https://example.org/why");
    assert(company.db.get("SELECT 1 FROM events e JOIN notices n ON n.event_id=e.id WHERE e.type='session.stopped' AND e.entity_id=? AND n.staff_id=?", flagged, manu).type != Json.Type.undefined);

    // A stop by the host before the backend had a session gives the prompt back, told why.
    const fourth = running(null);
    settle.settle(fourth, ada, claim, Outcome(error: ABORTED), Stopped(hostStopping: true), null);
    s = company.sessions.get(fourth);
    assert(s.status == SessionStatus.queued && s.prompt.get == RESTART_RESUME ~ "\n\nCount the rows." && s.prompt_wake.canFind("start"));

    // A stop someone asked for leaves it idle and discards what was in hand.
    const fifth = running(null);
    assert(settle.settle(fifth, ada, claim, Outcome(error: "killed"), Stopped(interruptedBy: "manu"), null).decision.kind == Kind.interrupted);
    s = company.sessions.get(fifth);
    assert(s.status == SessionStatus.idle && s.prompt.isNull && s.first_prompt_state == 2 && said.canFind("TOOL Turn interrupted by @manu"));

    // A limit holds the account, tells the people, and queues the session to carry on after the reset.
    const sixth = running("n-6");
    assert(settle.settle(sixth, ada, claim, Outcome(error: "You've hit your weekly limit"), Stopped.init, null).decision.kind == Kind.limited);
    s = company.sessions.get(sixth);
    assert(s.status == SessionStatus.queued && s.prompt.get.canFind("usage limit") && s.error.isNull);
    assert(company.accounts.holds(company.accounts.get(main)).length == 1 && company.db.get("SELECT 1 FROM events WHERE type='account.limited'").type != Json.Type.undefined);

    // A session asked to end is closed once its turn is over.
    const last = running("n-7");
    company.db.run("UPDATE sessions SET end_requested=1, summary='All done.' WHERE id=?", last);
    assert(settle.settle(last, ada, claim, Outcome.init, Stopped.init, null).decision.kind == Kind.finish);
    assert(company.sessions.get(last).status == SessionStatus.done);
}

/**
 * Measuring what turns draw from their sign-in's plan, for a client that reports only how much of its limits is left.
 *
 * Turns that overlap on one sign-in form a cluster, measured once before its first turn and once after its last;
 * `headcount.agent.planuse` says what is made of that. A turn that starts before the second measurement is done
 * joins the cluster, and the measurement is taken again when it has ended, so that no change is ever counted twice.
 *
 * A measurement is several runs of the client, each of which takes seconds. They run on threads of their own, and
 * what they found comes back through the host's mailbox. A turn that starts a cluster keeps its prompt back until the
 * first is done, which is little longer than its client takes to start. It does not wait for long: when a prompt has
 * been given by the time the readings are in, they may already hold some of what it used, and are not believed.
 */
module headcount.host.planuse;

import core.sync.condition : Condition;
import core.sync.mutex : Mutex;
import core.sync.semaphore : Semaphore;
import core.time : Duration, MonoTime, seconds;
import std.conv : to;
import std.typecons : Nullable;

import vibe.data.json : Json, serializeToJsonString;

import headcount.agent : Account, backendOf;
import headcount.agent.planuse;
import headcount.background : background;
import headcount.company : Company;
import headcount.company.types : AccountId;
import headcount.db : DB, now;
import headcount.host.mailbox : Mailbox;

/// How many readings make one measurement, unless two of them contradict each other before that.
private enum READINGS = 6;
/// How many clients one sign-in is asked by at a time, by all its measurements together.
private enum AT_ONCE = READINGS;

/**
 * One measurement in progress. A reading that outlives it counts as failed, and goes on holding its place among
 * those of its sign-in until its client has ended.
 */
private final class Measurement
{
    private WeeklyRead delegate() read;
    private Semaphore places;
    private void delegate(WeeklyEvidence) found;
    private MonoTime until;
    private Mutex lock;
    private Condition moved;
    private WeeklyRead[] reads;
    private size_t begun, pending;
    private bool over;

    private this(WeeklyRead delegate() read, Semaphore places, Duration patience, void delegate(WeeklyEvidence) found)
    {
        this.read = read;
        this.places = places;
        this.found = found;
        until = MonoTime.currTime + patience;
        lock = new Mutex;
        moved = new Condition(lock);
        background(&collect);
    }

    private void collect()
    {
        const begunAt = now();
        foreach (i; 0 .. AT_ONCE) background(&reading);
        WeeklyRead[] all;
        synchronized (lock)
        {
            while (!over)
            {
                const left = until - MonoTime.currTime;
                if (left <= Duration.zero) break;
                moved.wait(left);
            }
            // Those still out might have disagreed.
            if (!over)
                foreach (i; 0 .. pending ? pending : 1) reads ~= WeeklyRead(null, "timed out");
            over = true;
            all = reads;
        }
        found(evidence(all, begunAt));
    }

    private void reading()
    {
        for (;;)
        {
            synchronized (lock)
            {
                if (over || begun == READINGS) return;
                ++begun;
                ++pending;
            }
            const left = until - MonoTime.currTime;
            if (left <= Duration.zero || !places.wait(left)) return;
            WeeklyRead r;
            {
                scope (exit) places.notify();
                synchronized (lock)
                    if (over) return;
                try r = read();
                catch (Exception e) r = WeeklyRead(null, e.msg.length ? e.msg : "failed");
            }
            synchronized (lock)
            {
                if (over) return;
                --pending;
                reads ~= r;
                if (reads.length == READINGS || evidence(reads, null).conflict)
                {
                    over = true;
                    return moved.notifyAll();
                }
            }
        }
    }
}

final class PlanUse
{
    private Company company;
    private DB db;
    private Mailbox mail;
    private void delegate(string) log;

    private static final class Cluster
    {
        long id;
        string signIn;
        AccountId account, planned; // the account that began it, and the one whose plan prices it
        Nullable!double usdWeek;
        bool plansDiffer;
        size_t turns; // in progress
        size_t joined; // so far
        long unrecorded;
        bool measuring; // a measurement is being taken: the one before its turns, or the one after them
        bool first; // it is the one before them
        bool late; // a prompt was given before that one was done
    }

    private Cluster[string] open; // by sign-in
    private Cluster[long] byId;
    private Semaphore[string] places;

    /// How long a measurement waits for its readings.
    Duration patience = 15.seconds;

    /// Takes one reading. Called on a thread of its own; the account's backend is asked unless something else is put here.
    WeeklyRead delegate(const Account a, string[string] env, string cwd) read;

    this(Company company, Mailbox mail, void delegate(string) log)
    {
        this.company = company;
        db = company.db;
        this.mail = mail;
        this.log = log;
        read = (const Account a, string[string] env, string cwd) => backendOf(a).weekly(a, env, cwd);
    }

    /// Clusters an earlier host left open can no longer be measured.
    void recover()
    {
        foreach (row; db.all("SELECT id FROM quota_clusters WHERE status='open'")) abandon(row["id"].get!long);
    }

    private void abandon(long id)
    {
        db.tx({
            db.run("UPDATE quota_clusters SET status='abandoned', ended_at=COALESCE(ended_at, ?) WHERE id=?", now(), id);
            db.run("UPDATE quota_estimates SET usd=NULL, status='unestimated', reason='abandoned' WHERE cluster_id=?", id);
        });
    }

    /**
     * A turn on an account is about to start: put it in its sign-in's cluster, begun now when there is none. Returns the
     * cluster, or 0 when what the turn uses is not measured. Accounts that share a sign-in share its cluster. The price is
     * that of the plan when the cluster began.
     */
    long join(const Account a)
    {
        auto backend = backendOf(a);
        if (!backend.planned(a.kind)) return 0;
        const signIn = backend.sharedSignIn(a);
        const planned = a.parent_account_id.get(a.id);
        const plan = backend.plan(a);
        Nullable!double usdWeek;
        if (!plan.isNull) usdWeek = weeklyUsd(plan.get.usd_month);
        if (auto found = signIn in open)
        {
            auto c = *found;
            // Two accounts of one sign-in that name different plans leave its price unknown.
            if (planned != c.planned && usdWeek != c.usdWeek && !c.plansDiffer)
            {
                c.plansDiffer = true;
                db.run("UPDATE quota_clusters SET plans_differ=1 WHERE id=?", c.id);
            }
            ++c.turns;
            ++c.joined;
            return c.id;
        }
        auto c = new Cluster;
        c.id = db.insert("INSERT INTO quota_clusters (account_id, account_name, signin, started_at, status, plan, usd_week, allocation_version) VALUES (?,?,?,?,'open',?,?,?)",
            a.id, a.name, signIn, now(), plan.isNull ? Nullable!string.init : Nullable!string(serializeToJsonString(plan.get)), usdWeek, ALLOCATION_VERSION);
        c.signIn = signIn;
        c.account = a.id;
        c.planned = planned;
        c.usdWeek = usdWeek;
        c.turns = c.joined = 1;
        open[signIn] = byId[c.id] = c;
        c.measuring = c.first = measure(a, signIn, (WeeklyEvidence e) {
            c.measuring = c.first = false;
            // Its turns may have ended by now.
            scope (exit) if (!c.turns) settle(c);
            if (!c.late) db.run("UPDATE quota_clusters SET before_json=? WHERE id=?", e.json.toString, c.id);
        });
        return c.id;
    }

    /// Whether a turn of a cluster should keep its prompt back, because the measurement before the first is not done.
    bool keepsBack(long cluster) const
    {
        const found = cluster in byId;
        return found !is null && found.first;
    }

    /// A turn of a cluster is about to give its client the prompt, and may use some of the plan from now on.
    void prompted(long cluster)
    {
        if (auto found = cluster in byId)
            if (found.first) found.late = true;
    }

    /// A turn is over. `ledger` is its row there; null when it left none, which spoils the estimate of the turns it ran among.
    void leave(long cluster, Nullable!long ledger)
    {
        auto found = cluster in byId;
        auto c = found is null ? null : *found;
        scope (exit)
            if (c !is null)
            {
                if (c.turns) --c.turns;
                if (!c.turns && !c.measuring) settle(c);
            }
        // Remembered here too: a database that refuses to write must not have the others share what this turn used.
        void unrecorded()
        {
            if (c !is null) ++c.unrecorded;
            db.run("UPDATE quota_clusters SET unrecorded_turns=unrecorded_turns+1 WHERE id=?", cluster);
        }

        if (ledger.isNull) return unrecorded();
        try db.run("INSERT OR REPLACE INTO quota_estimates (ledger_id, cluster_id, usd, status, reason) VALUES (?,?,NULL,'pending',NULL)", ledger.get, cluster);
        catch (Exception e)
        {
            unrecorded();
            throw e;
        }
    }

    /// Whether anything is being measured or is still to be.
    bool busy() const => open.length != 0;

    // Start measuring; what is found is handed to `then` on the host's thread. False when the client cannot be run at all.
    private bool measure(const Account a, string signIn, void delegate(WeeklyEvidence) then)
    {
        string[string] env;
        try env = company.accounts.environment(Nullable!Account(cast() a));
        catch (Exception e)
        {
            log("[host] the plan use of " ~ a.name ~ " cannot be measured: " ~ e.msg);
            return false;
        }
        const cwd = db.context is null ? "." : db.context.home;
        if (signIn !in places) places[signIn] = new Semaphore(AT_ONCE);
        auto reader = read;
        new Measurement(() => reader(a, env, cwd), places[signIn], patience, (WeeklyEvidence e) { mail.send({ then(e); }); });
        return true;
    }

    private void settle(Cluster c)
    {
        Account account;
        try account = company.accounts.get(c.account);
        catch (Exception)
        {
            forget(c);
            return abandon(c.id);
        }
        const joined = c.joined;
        c.measuring = measure(account, c.signIn, (WeeklyEvidence e) {
            c.measuring = false;
            if (c.turns) return; // a turn started meanwhile: what was read belongs to nobody
            if (c.joined != joined) return settle(c); // and has already ended
            finish(c, Nullable!WeeklyEvidence(e));
        });
        if (!c.measuring) finish(c, Nullable!WeeklyEvidence.init);
    }

    private void forget(Cluster c)
    {
        open.remove(c.signIn);
        byId.remove(c.id);
    }

    private void finish(Cluster c, Nullable!WeeklyEvidence after)
    {
        static struct Kept
        {
            Nullable!double usd_week;
            Nullable!string before_json;
            long unrecorded_turns, plans_differ;
        }

        static struct Earlier
        {
            Nullable!string after_json;
        }

        static Nullable!WeeklyEvidence read(const Nullable!string stored) => stored.isNull ? Nullable!WeeklyEvidence.init : WeeklyEvidence.kept(stored.get);

        forget(c);
        try db.tx({
            import std.algorithm : map, max;
            import std.array : array;

            const kept = db.one!Kept("SELECT usd_week, before_json, unrecorded_turns, plans_differ FROM quota_clusters WHERE id=?", c.id).get;
            const earlier = db.one!Earlier("SELECT after_json FROM quota_clusters WHERE signin=? AND status='closed' AND id<? ORDER BY id DESC LIMIT 1", c.signIn, c.id);
            const changed = changes(read(kept.before_json), after, earlier.isNull ? Nullable!WeeklyEvidence.init : read(earlier.get.after_json));
            const turns = db.list!ClusterTurn("SELECT l.id ledger_id, l.tokens_in, l.tokens_out, l.cache_read FROM quota_estimates e JOIN ledger l ON l.id=e.ledger_id WHERE e.cluster_id=? ORDER BY l.id", c.id);
            foreach (t; allocate(turns, changed, kept.usd_week, max(c.unrecorded, kept.unrecorded_turns)))
            {
                if ((c.plansDiffer || kept.plans_differ) && t.status != "unestimated")
                    t = TurnEstimate(t.ledger_id, Nullable!double.init, "unestimated", Nullable!string("plans differ for one sign-in"));
                db.run("UPDATE quota_estimates SET usd=?, status=?, reason=? WHERE ledger_id=?", t.usd, t.status, t.reason, t.ledger_id);
            }
            db.run("UPDATE quota_clusters SET status='closed', ended_at=?, after_json=?, deltas_json=? WHERE id=?", now(),
                after.isNull ? Nullable!string.init : Nullable!string(after.get.json.toString), Json(changed.map!(d => d.json).array).toString, c.id);
        });
        catch (Exception e) log("[host] the plan use of cluster " ~ c.id.to!string ~ " could not be settled: " ~ e.msg);
    }
}

unittest
{
    import core.atomic : atomicLoad, atomicOp, atomicStore;
    import core.time : msecs;
    import std.math : isClose;

    import headcount.agent : AccountKind;
    import headcount.company : testCompany;
    import headcount.company.accounts : AccountSpec;
    import headcount.company.org : Hire;
    import headcount.company.types : StaffKind;

    auto company = testCompany();
    scope (exit) company.close();
    auto db = company.db;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.human)).id;
    const session = db.insert("INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,'done',?,?)", ada, now(), now());

    void plan(string name, string id)
    {
        company.accounts.define(AccountSpec(name: name, provider: Nullable!string("gemini"), kind: Nullable!AccountKind(AccountKind.machine), plan: Nullable!string(id)));
    }

    plan("gemini", "ai-pro");
    Account account(string name = "gemini") => company.accounts.get(name);
    long turn(long tokens) => db.insert("INSERT INTO ledger (session_id,staff_id,runtime,model,account_id,tokens_in,tokens_out,cache_read,cache_write,at) VALUES (?,?,'gemini','gemini-4',?,?,0,0,0,?)",
        session, ada, account.id, tokens, now());
    auto estimate(long ledger) => db.get("SELECT usd, status, reason FROM quota_estimates WHERE ledger_id=?", ledger);

    auto mail = new Mailbox;
    string[] logged;
    auto use = new PlanUse(company, mail, (string line) { logged ~= line; });
    shared double left = 0.9;
    shared int asked;
    use.read = (const Account a, string[string] env, string cwd) {
        atomicOp!"+="(asked, 1);
        return weeklyRead(testUsage(atomicLoad(left)));
    };
    void settled(PlanUse of)
    {
        while (of.busy)
        {
            assert(mail.wait(20.seconds), "nothing was measured");
            mail.drain();
        }
    }

    // Join, and have the cluster's first measurement come in.
    long join(PlanUse of, string name = "gemini")
    {
        const id = of.join(account(name));
        while (db.get("SELECT before_json FROM quota_clusters WHERE id=?", id)["before_json"].type == Json.Type.null_)
        {
            assert(mail.wait(20.seconds), "nothing was measured");
            mail.drain();
        }
        return id;
    }

    alias Row = Nullable!long;

    // Two turns that overlap are measured together, at the price the plan had when the first began. The companion shares the sign-in.
    auto first = join(use), second = join(use, "gemini-3p");
    assert(first && first == second && atomicLoad(asked) == READINGS);
    plan("gemini", "ai-ultra-20x");
    atomicStore(left, 0.8);
    const a = turn(100), b = turn(300);
    use.leave(first, Row(a));
    assert(use.busy && estimate(a)["status"] == "pending");
    use.leave(second, Row(b));
    settled(use);
    assert(estimate(a)["status"] == "estimated" && atomicLoad(asked) == 2 * READINGS);
    assert(isClose(estimate(a)["usd"].get!double + estimate(b)["usd"].get!double, weeklyUsd(19.99) * 0.5 * 0.1) && isClose(estimate(b)["usd"].get!double, 3 * estimate(a)["usd"].get!double));

    // A turn that starts while the last measurement is taken joins the cluster, and it is measured again.
    auto p = join(use);
    atomicStore(left, 0.75);
    const c = turn(100), d = turn(100);
    use.leave(p, Row(c));
    assert(use.join(account) == p);
    atomicStore(left, 0.7);
    use.leave(p, Row(d));
    settled(use);
    assert(isClose(estimate(c)["usd"].get!double, weeklyUsd(199.99) * 0.5 * 0.05) && estimate(d)["status"] == "estimated");

    // A turn keeps its prompt back while the first measurement is taken. One given before that was done may have used
    // what the readings then agree on, so they are not believed; it is settled once they are in, though it is over by then.
    {
        auto read = use.read;
        scope (exit) use.read = read;
        auto go = new Semaphore;
        use.read = (const Account a, string[string] env, string cwd) {
            go.wait();
            return read(a, env, cwd);
        };
        const quick = use.join(account);
        assert(use.keepsBack(quick) && use.join(account) == quick && !use.keepsBack(0));
        use.prompted(quick);
        atomicStore(left, 0.65);
        const q = turn(50), q2 = turn(50);
        use.leave(quick, Row(q));
        use.leave(quick, Row(q2));
        foreach (_; 0 .. 2 * READINGS) go.notify();
        settled(use);
        assert(estimate(q)["status"] == "unestimated" && estimate(q)["reason"] == "missing" && !use.keepsBack(quick));
        // The next one, measured in time, is believed again.
        foreach (_; 0 .. 2 * READINGS) go.notify();
        const next = join(use), n = turn(50);
        use.prompted(next);
        atomicStore(left, 0.62);
        use.leave(next, Row(n));
        settled(use);
        assert(estimate(n)["status"] == "estimated" && estimate(n)["usd"].get!double > 0, estimate(n).toString);
    }

    // Something else used the sign-in in between: its limit is withheld.
    atomicStore(left, 0.6);
    p = join(use);
    atomicStore(left, 0.5);
    const e = turn(10);
    use.leave(p, Row(e));
    settled(use);
    assert(estimate(e)["status"] == "partial" && estimate(e)["reason"] == "measured Claude/GPT; withheld Gemini (outside use)");

    // A turn that left no record spoils the estimate of the one it ran beside, also when the database refused it.
    foreach (refused; [false, true])
    {
        p = join(use);
        use.join(account);
        const kept = turn(100), lost = turn(100);
        use.leave(p, Row(kept));
        if (!refused) use.leave(p, Row.init);
        else
        {
            import std.exception : assertThrown;

            db.run("CREATE TEMP TRIGGER refuse BEFORE INSERT ON quota_estimates WHEN NEW.ledger_id=" ~ lost.to!string ~ " BEGIN SELECT RAISE(ABORT, 'refused'); END");
            assertThrown(use.leave(p, Row(lost)));
            db.run("DROP TRIGGER refuse");
        }
        settled(use);
        assert(estimate(kept)["status"] == "unestimated" && estimate(kept)["reason"] == "unrecorded turn");
    }

    // Two accounts of one sign-in with different plans leave the price unknown.
    plan("gemini-alt", "ai-pro");
    p = join(use);
    assert(use.join(account("gemini-alt")) == p);
    const f = turn(100), g = turn(100);
    use.leave(p, Row(f));
    use.leave(p, Row(g));
    settled(use);
    assert(estimate(f)["reason"] == "plans differ for one sign-in" && estimate(g)["usd"].type == Json.Type.null_);

    // Let the first measurement expire without starting a client.
    auto slow = new PlanUse(company, mail, (string line) { logged ~= line; });
    slow.patience = Duration.zero;
    shared int unexpected;
    slow.read = (const Account, string[string], string) {
        atomicOp!"+="(unexpected, 1);
        return WeeklyRead(null, "unexpected");
    };
    p = join(slow);

    // Fill every place for this sign-in before expiring a measurement. A deadline alone
    // cannot tell us how many of its threads the scheduler has started.
    auto places = slow.places[slow.byId[p].signIn];
    auto entered = new Semaphore, let = new Semaphore, expired = new Semaphore;
    scope (failure) foreach (slot; 0 .. AT_ONCE) let.notify();
    auto blocked = new Measurement({
        entered.notify();
        let.wait();
        return WeeklyRead(null, "too late");
    }, places, 20.seconds, (WeeklyEvidence e) { expired.notify(); });
    foreach (slot; 0 .. AT_ONCE) assert(entered.wait(20.seconds), "a reader never started");
    synchronized (blocked.lock)
    {
        assert(!blocked.over && blocked.pending == AT_ONCE);
        blocked.until = MonoTime.currTime;
        blocked.moved.notifyAll();
    }
    assert(expired.wait(20.seconds), "the measurement did not time out");

    // The last measurement must time out too. The clients still hold their places
    // even though their measurement has already returned.
    slow.patience = 50.msecs;
    const h = turn(10);
    slow.leave(p, Row(h));
    settled(slow);
    assert(estimate(h)["status"] == "unestimated" && estimate(h)["reason"] == "missing");
    assert(atomicLoad(unexpected) == 0 && !places.tryWait());
    foreach (slot; 0 .. AT_ONCE) let.notify();
    foreach (slot; 0 .. AT_ONCE) assert(places.wait(20.seconds), "a reader kept its place after returning");
    foreach (slot; 0 .. AT_ONCE) places.notify();

    // What a host that stopped left open is given up at the next start. An API key has no plan to measure.
    p = join(use);
    const i = turn(10);
    db.run("INSERT INTO quota_estimates (ledger_id, cluster_id, usd, status) VALUES (?,?,NULL,'pending')", i, p);
    new PlanUse(company, mail, (string line) { logged ~= line; }).recover();
    assert(estimate(i)["status"] == "unestimated" && estimate(i)["reason"] == "abandoned");
    company.accounts.define(AccountSpec(name: "key", provider: Nullable!string("gemini"), kind: Nullable!AccountKind(AccountKind.apiKey), value: Nullable!string("GEMINI_TEST_KEY")));
    assert(!use.join(account("key")));
    assert(!logged.length);
}

/**
 * One sign-in used by several companies.
 *
 * The companies one server runs often run their agents on the same sign-in. Its usage is one figure and its
 * limits fall on all of them, so what one company learns of it is given to the others: the newest reading, and
 * every hold. The first company that has the sign-in reads its usage; the others take that reading.
 *
 * A reading that failed is never put in the place of a good one: what a good reading says of a used-up limit
 * must outlast a client that does not answer. It is noted beside the good one, or stands alone where there is
 * none. The others are told of it too, when it was tried and that it failed, or they would show an account
 * nobody ever looked at however often a new reading is asked for. They are not told why, but for one reason.
 */
module headcount.host.signins;

import core.time : Duration, minutes, MonoTime, seconds;
import std.algorithm : canFind;
import std.datetime.systime : Clock, SysTime;
import std.datetime.timezone : UTC;
import std.typecons : Nullable;

import headcount.agent : Account, AccountKind, QuotaHold, UsageReading;
import headcount.agent.account : longest, reconcile;
import headcount.company : Company;
import headcount.company.context : companyRootKey;
import headcount.db : parseTime;

/// A reading younger than this is taken as it is; an older one is read again by the company that reads the sign-in.
enum Duration FRESH = 5.minutes;

/**
 * What the other companies on a sign-in are told of a reading that failed. That nobody is signed in is a fact of the
 * sign-in, the same for all of them, and their agents are kept from starting on it as the reading company's are. Any
 * other reason may name what is the reading company's own (an account, a folder, a setting), so it stays there and
 * in the server's log.
 */
enum FAILED_ELSEWHERE = "another company on this server reads this sign-in, and its reading failed; the server's log says why";

private enum SIGNED_OUT = "Not signed in";

/// The sign-in an account uses on this machine: the same key in every company. Where a sign-in's limits are split between
/// accounts, each part has a key of its own: neither a reading nor a hold of one says anything of the other.
string signInOf(const Account a, const string[string] env)
{
    import headcount.agent : backendOf;

    return wholeSignIn(a, env) ~ (backendOf(a).splitsQuota(a.kind) && !a.parent_account_id.isNull ? "#companion" : "");
}

private string wholeSignIn(const Account a, const string[string] env)
{
    import std.path : buildPath;

    if (a.kind == AccountKind.profile) return a.provider ~ ":" ~ companyRootKey(a.value);
    if (a.kind == AccountKind.apiKey) return a.provider ~ ":env:" ~ a.value;
    const home = env.get("USERPROFILE", env.get("HOME", "."));
    if (a.provider == "codex") return "codex:" ~ companyRootKey(env.get("CODEX_HOME", null).length ? env["CODEX_HOME"] : buildPath(home, ".codex"));
    if (a.provider == "claude") return "claude:" ~ companyRootKey(env.get("CLAUDE_CONFIG_DIR", null).length ? env["CLAUDE_CONFIG_DIR"] : buildPath(home, ".claude"));
    return a.provider ~ ":machine";
}

final class SignIns
{
    private struct Member
    {
        Company company;
        void delegate(string account) read; // starts a reading of one of its accounts
    }

    private struct Held
    {
        Member member;
        Account account;
    }

    private Member[] members;
    private void delegate(string) log;
    private const string[string] env;

    this(void delegate(string) log, const string[string] env = null)
    {
        import std.process : environment;

        this.log = log;
        this.env = env is null ? cast(const) environment.toAA : env;
    }

    /// A company whose agents run here joins; `read` starts a reading of one of its accounts by name.
    void join(Company company, void delegate(string account) read)
    {
        // A reading that fails must not hide a good one, the company's own or one another company gave.
        company.accounts.keepSuccessfulUsage = true;
        members ~= Member(company, read);
    }

    // Every enabled account, by its sign-in, in the order the companies joined.
    private Held[][string] bySignIn()
    {
        Held[][string] found;
        foreach (m; members)
            foreach (a; m.company.accounts.all)
                if (a.disabled_at.isNull) found[signInOf(a, env)] ~= Held(m, a);
        return found;
    }

    private static string nameOf(Held h) => (h.member.company.db.context is null ? "" : h.member.company.db.context.id) ~ "/" ~ h.account.name;

    // When an account's last good reading was taken.
    private static Nullable!SysTime checkedAt(const Account a)
    {
        return a.usage.isNull || !a.usage.get.ok ? Nullable!SysTime.init : a.usage.get.checked;
    }

    // The last reading of an account that failed: when it was tried, as the account has it, and why.
    private struct Failure
    {
        SysTime at;
        string when, error;
    }

    private static Nullable!Failure failed(const Account a)
    {
        if (a.usage.isNull) return Nullable!Failure.init;
        const u = a.usage.get;
        if (u.ok && u.failed_probe.isNull) return Nullable!Failure.init;
        const when = u.ok ? u.failed_probe.get.at : u.checked_at;
        auto at = parseTime(when);
        return at.isNull ? Nullable!Failure.init : Nullable!Failure(Failure(at.get, when, u.ok ? u.failed_probe.get.error : u.error.get("")));
    }

    // What belongs to the company that took a reading stays there: when it first saw each model, and why a reading of its own failed.
    // The account given the reading keeps the note of a failure of its own that is newer: the store sees to that for every reading.
    private void store(Held to, UsageReading reading)
    {
        reading.failed_probe.nullify();
        reading.model_first_seen = null;
        try to.member.company.accounts.setUsage(to.account.id, reading, true);
        catch (Exception e) log("[host] " ~ nameOf(to) ~ ": shared usage reading not stored: " ~ e.msg);
    }

    // Tell an account of a reading of its sign-in that failed in another company: when, and no more of why than every company may know.
    private void note(Held to, Failure failure)
    {
        UsageReading none;
        none.checked_at = failure.when;
        none.error = failure.error == SIGNED_OUT ? SIGNED_OUT : FAILED_ELSEWHERE;
        try to.member.company.accounts.setUsage(to.account.id, none, true);
        catch (Exception e) log("[host] " ~ nameOf(to) ~ ": shared usage failure not stored: " ~ e.msg);
    }

    /**
     * Whether an account's usage is read for it by another company. Then a reading that company has, if fresh,
     * is taken now, unless a new one was `asked` for; otherwise that company is asked to read, and what it finds
     * is shared when it has it.
     */
    bool readElsewhere(Company company, const Account a, bool asked = false, SysTime at = Clock.currTime(UTC()))
    {
        auto same = signInOf(a, env) in bySignIn();
        if (same is null) return false;
        auto owner = (*same)[0];
        if (owner.member.company is company) return false;
        const taken = checkedAt(owner.account), stored = parseTime(owner.account.usage_at.get(""));
        if (!asked && !taken.isNull && !stored.isNull && at - taken.get <= FRESH && at - stored.get <= FRESH)
        {
            foreach (h; *same)
                if (h.member.company is company && h.account.id == a.id && (checkedAt(h.account).isNull || checkedAt(h.account).get < taken.get)) store(h, owner.account.usage.get);
            return true;
        }
        owner.member.read(owner.account.name);
        return true;
    }

    /// An account of a company ran into a limit: the hold on it goes to every account on its sign-in now.
    void limited(Company company, const Account a)
    {
        share(company.accounts.holds(company.accounts.get(a.id)), signInOf(a, env));
    }

    /// How often what the accounts have is compared. A limit run into, and a reading asked for, are shared at once and do not wait for it.
    enum SHARE_EVERY = 5.seconds;
    private MonoTime shared_;

    /// `share`, for the hosts to call on every pass: they all share the same accounts, so one of them does it for all, and not each time.
    void pass(MonoTime at = MonoTime.currTime)
    {
        if (shared_ != MonoTime.init && at - shared_ < SHARE_EVERY) return;
        shared_ = at;
        share();
    }

    /**
     * Give every account on a sign-in the newest reading any of them has, and every hold any of them carries;
     * and, when a reading failed after that one, the time of it and that it failed.
     * `reported` are holds just placed on an account of the sign-in `only`, which may itself be disabled.
     */
    void share(QuotaHold[] reported = null, string only = null)
    {
        foreach (key, list; bySignIn())
        {
            if (only.length && key != only) continue;
            if (list.length < 2 && !reported.length) continue;
            // The reading first, so that a hold is judged against what the account knew before.
            Nullable!UsageReading newest;
            Nullable!SysTime newestAt;
            foreach (h; list)
            {
                const at = checkedAt(h.account);
                if (!at.isNull && (newestAt.isNull || at.get > newestAt.get))
                {
                    newestAt = at;
                    newest = h.account.usage;
                }
            }
            if (!newest.isNull)
                foreach (h; list)
                    if (checkedAt(h.account).isNull || checkedAt(h.account).get < newestAt.get) store(h, newest.get);

            // A reading that failed since: the accounts that know of none so late are told. One that is older than
            // the newest good reading is over, and is told to nobody.
            Nullable!Failure latest;
            foreach (h; list)
            {
                auto own = failed(h.account);
                if (!own.isNull && (latest.isNull || own.get.at > latest.get.at)) latest = own;
            }
            if (!latest.isNull && (newestAt.isNull || latest.get.at > newestAt.get))
                foreach (h; list)
                {
                    const own = failed(h.account);
                    if (own.isNull || own.get.at < latest.get.at) note(h, latest.get);
                }

            // Each company records the exact holds before a retry can start.
            // A committed success on any copy completes that same decision
            // after a restart, even if another company still has its old holds.
            bool released(Held owner, const QuotaHold hold)
            {
                import headcount.db : found;
                if (owner.account.provider != "claude" || hold.reason != "weekly limit" || hold.quota.isNull
                    || !hold.quota.get.unclassified || hold.quota.get.provisional || hold.quota.get.keys.length) return false;
                auto receipt = owner.member.company.db.get(`SELECT json_extract(payload,'$.attempt') attempt FROM events
                    WHERE type='account.retry_spent' AND entity_type='account' AND entity_id=?
                    AND json_extract(payload,'$.since')=? AND json_extract(payload,'$.until')=? ORDER BY id DESC LIMIT 1`,
                    owner.account.id, hold.quota.get.since, hold.until);
                if (!receipt.found) return false;
                foreach (h; list)
                    if (h.member.company.db.get(`SELECT 1 FROM events WHERE type='account.retry_finished'
                        AND entity_type='account' AND entity_id=? AND json_extract(payload,'$.released')=1
                        AND json_extract(payload,'$.attempt')=? LIMIT 1`, h.account.id, receipt["attempt"].get!string).found) return true;
                return false;
            }

            QuotaHold[][] holds;
            QuotaHold[] kept;
            void keep(QuotaHold hold)
            {
                auto still = newest.isNull ? Nullable!QuotaHold(hold) : reconcile(hold, Nullable!UsageReading.init, newest.get);
                if (!still.isNull && !kept.canFind(still.get)) kept ~= still.get;
            }

            foreach (hold; reported) keep(hold);
            foreach (h; list)
            {
                holds ~= h.member.company.accounts.holds(h.member.company.accounts.get(h.account.id));
                foreach (hold; holds[$ - 1]) if (!released(h, hold)) keep(hold);
            }
            const last = longest(kept);
            foreach (i, h; list)
            {
                if (holds[i] == kept) continue;
                const name = nameOf(h);
                try
                {
                    h.member.company.accounts.setHolds(h.account.id, kept);
                    const before = longest(holds[i]);
                    if (!last.isNull && (before.isNull || parseTime(last.get.until).get(SysTime.min) > parseTime(before.get.until).get(SysTime.min)))
                        log("[host] " ~ name ~ ": shared quota held until " ~ last.get.until);
                }
                catch (Exception e) log("[host] " ~ name ~ ": could not apply the shared hold: " ~ e.msg);
            }
        }
    }
}

unittest
{
    import core.time : hours;
    import std.algorithm : startsWith;

    import headcount.company : testCompany;
    import headcount.company.accounts : AccountSpec;
    import headcount.db : timestamp;

    auto acme = testCompany(), bolt = testCompany();
    scope (exit) acme.close();
    scope (exit) bolt.close();
    foreach (company; [acme, bolt])
    {
        AccountSpec spec = {name: "main", provider: "claude", kind: AccountKind.profile, value: "C:/profiles/main"};
        company.accounts.define(spec);
    }
    AccountSpec own = {name: "own", provider: "claude", kind: AccountKind.profile, value: "C:/profiles/own"};
    acme.accounts.define(own);
    const env = ["USERPROFILE": "C:/Users/op", "CODEX_HOME": "D:/codex"];
    assert(signInOf(acme.accounts.get("main"), env) == signInOf(bolt.accounts.get("main"), env) && signInOf(acme.accounts.get("own"), env) != signInOf(acme.accounts.get("main"), env));
    Account machine = {provider: "codex", kind: AccountKind.machine};
    assert(signInOf(machine, env) == "codex:" ~ companyRootKey("D:/codex"));
    machine.provider = "claude";
    assert(signInOf(machine, env) == "claude:" ~ companyRootKey("C:/Users/op/.claude"));

    // The two accounts of one Antigravity sign-in share nothing.
    Account google = {provider: "gemini", kind: AccountKind.machine}, companion = {provider: "gemini", kind: AccountKind.machine};
    companion.parent_account_id = typeof(google.id)(4);
    assert(signInOf(google, env) == "gemini:machine" && signInOf(companion, env) == "gemini:machine#companion");

    string[] said, read;
    auto signIns = new SignIns((line) { said ~= line; }, env);
    signIns.join(acme, (account) { read ~= "acme/" ~ account; });
    signIns.join(bolt, (account) { read ~= "bolt/" ~ account; });
    const at = Clock.currTime(UTC());
    UsageReading taken(SysTime when, string plan)
    {
        UsageReading r;
        r.ok = true;
        r.checked_at = when.timestamp;
        r.plan = plan;
        return r;
    }

    // The first company with a sign-in reads it; the other takes what that one has, or has it read again when that is old.
    auto mine = acme.accounts.get("main"), theirs = bolt.accounts.get("main");
    assert(!signIns.readElsewhere(acme, mine, false, at) && !signIns.readElsewhere(acme, acme.accounts.get("own"), false, at));
    assert(signIns.readElsewhere(bolt, theirs, false, at) && read == ["acme/main"]);
    acme.accounts.setUsage(mine.id, taken(at, "max"));
    assert(signIns.readElsewhere(bolt, theirs, false, at) && read.length == 1 && bolt.accounts.get("main").usage.get.plan.get == "max");
    assert(signIns.readElsewhere(bolt, bolt.accounts.get("main"), false, at + 6.minutes) && read == ["acme/main", "acme/main"]);

    // Asked for by a person, it is read again however fresh it is.
    const reads = read.length;
    assert(signIns.readElsewhere(bolt, bolt.accounts.get("main"), true, at) && read.length == reads + 1);

    // The newest reading goes to every account on the sign-in, whichever company took it.
    bolt.accounts.setUsage(theirs.id, taken(at + 1.minutes, "max 20x"));
    signIns.share();
    assert(acme.accounts.get("main").usage.get.plan.get == "max 20x" && acme.accounts.get("own").usage.isNull);

    // A limit one company ran into holds the others too, and is said once.
    auto hold = QuotaHold((at + 1.hours).timestamp, "usage limit reached");
    bolt.accounts.setHolds(theirs.id, [hold]);
    signIns.limited(bolt, theirs);
    assert(acme.accounts.holds(acme.accounts.get("main"), at) == [hold] && said.length == 1 && said[0].startsWith("[host] /main: shared quota held until "));
    signIns.share();
    assert(said.length == 1 && bolt.accounts.holds(bolt.accounts.get("main"), at) == [hold]);
}

// A reading that fails, on a sign-in two companies share. Each company has a watch of its own, as its host has, and the
// sign-in's client is a made-up one that answers whatever it is told to.
unittest
{
    import core.atomic : atomicLoad, atomicOp;
    import core.time : hours, msecs;
    import std.algorithm : count, startsWith;

    import headcount.agent : FailedProbe;
    import headcount.company : testCompany;
    import headcount.company.accounts : AccountSpec;
    import headcount.db : now, timestamp;
    import headcount.host.mailbox : Mailbox;
    import headcount.host.usage : UsageWatch;

    auto acme = testCompany(), bolt = testCompany();
    scope (exit) acme.close();
    scope (exit) bolt.close();
    foreach (company; [acme, bolt])
        foreach (name; ["main", "second", "third", company is acme ? "acme-only" : "bolt-only"])
        {
            AccountSpec spec = {name: name, provider: "claude", kind: AccountKind.profile, value: "C:/profiles/" ~ name};
            company.accounts.define(spec);
        }

    static struct Answer
    {
        string at, plan, error;
    }

    // What the client says next, and how often each company's host started it. A reading runs on a thread of its own:
    // the answer is changed only while none is running.
    Answer next;
    shared int[2] started;
    string[] said;
    auto signIns = new SignIns((line) { said ~= line; }, ["USERPROFILE": "C:/Users/op"]);
    auto mail = new Mailbox;
    UsageWatch watching(Company company, size_t which)
    {
        auto watch = new UsageWatch(company, mail, (line) { said ~= line; });
        watch.read = (const Account a, string[string] env, string cwd) {
            atomicOp!"+="(started[which], 1);
            UsageReading r;
            r.checked_at = next.at;
            r.ok = !next.error.length;
            if (r.ok) r.plan = next.plan;
            else r.error = next.error;
            return r;
        };
        // As a host joins: host/package.d.
        signIns.join(company, (string account) { watch.refresh(account); });
        watch.elsewhere = (const Account a, bool asked) => signIns.readElsewhere(company, a, asked);
        return watch;
    }

    auto watches = [watching(acme, 0), watching(bolt, 1)];
    const began = Clock.currTime(UTC());
    size_t step;
    // A person asks for a new reading of an account in one of the companies; the client answers; the hosts' next pass shares.
    // `back`: the reading is of that much earlier, as one that was begun before another and finished after it.
    void checkNow(Company where, string plan, string error, Duration back = Duration.zero, string name = "main")
    {
        next = Answer((began + (++step).seconds - back).timestamp, plan, error);
        watches[where is acme ? 0 : 1].refresh(name, true);
        while (watches[0].pending || watches[1].pending)
        {
            mail.wait(5.seconds);
            mail.drain();
        }
        signIns.share();
    }

    UsageReading of(Company company, string name = "main") => company.accounts.get(name).usage.get;
    enum PRIVATE = "Claude Code could not be started: C:/companies/acme/tools/claude.cmd is not there";

    // Nobody is signed in, and no reading was ever taken. Asked for in the second company, the first reads, once; both
    // then say so, with the time it was tried. Before, the second showed an account nobody had looked at.
    const since = now();
    checkNow(bolt, null, "Not signed in");
    assert(atomicLoad(started[0]) == 1 && atomicLoad(started[1]) == 0);
    foreach (company; [acme, bolt])
        assert(!of(company).ok && of(company).error.get == "Not signed in" && of(company).checked_at == next.at && company.accounts.get("main").usage_at.get >= since);
    assert(said.count!(line => line.startsWith("[host] usage reading of account")) == 1);
    // Told once: the next pass has nothing new to say.
    const told = bolt.accounts.get("main").usage_at.get, shown = bolt.accounts.get("main").usage_json.get;
    signIns.share();
    assert(bolt.accounts.get("main").usage_at.get == told && bolt.accounts.get("main").usage_json.get == shown);
    // Asked for in the first company, the second hears of it as well.
    checkNow(acme, null, "Not signed in");
    assert(of(bolt).checked_at == next.at && atomicLoad(started[1]) == 0);

    // The provider's client cannot be had, and says so in words that are the reading company's own. The other is told
    // when, and that it failed; not why.
    checkNow(bolt, null, PRIVATE);
    assert(of(acme).error.get == PRIVATE && !of(bolt).ok && of(bolt).error.get == FAILED_ELSEWHERE && of(bolt).checked_at == next.at);
    assert(!bolt.accounts.get("main").usage_json.get.canFind("acme") && !bolt.accounts.get("main").usage_json.get.canFind("C:/companies"));

    // It answers again: both have the reading, and nothing of a failure.
    checkNow(bolt, "max", null);
    foreach (company; [acme, bolt])
        assert(of(company).ok && of(company).plan.get == "max" && of(company).checked_at == next.at && of(company).failed_probe.isNull && of(company).error.isNull);
    const good = next.at;

    // A limit one of them ran into holds both. Then the client fails again: the good reading and the hold stay in both,
    // and the failure is noted beside them, the reason in the reading company alone.
    auto hold = QuotaHold((began + 1.hours).timestamp, "usage limit reached");
    bolt.accounts.setHolds(bolt.accounts.get("main").id, [hold]);
    signIns.limited(bolt, bolt.accounts.get("main"));
    checkNow(bolt, null, PRIVATE);
    foreach (company; [acme, bolt])
        assert(of(company).ok && of(company).plan.get == "max" && of(company).checked_at == good && of(company).failed_probe.get.at == next.at
            && company.accounts.holds(company.accounts.get("main"), began) == [hold]);
    assert(of(acme).failed_probe.get.error == PRIVATE && of(bolt).failed_probe.get.error == FAILED_ELSEWHERE && !bolt.accounts.get("main").usage_json.get.canFind("acme"));
    // Signed out since: that much every company is told.
    checkNow(acme, null, "Not signed in");
    assert(of(acme).ok && of(bolt).ok && of(bolt).failed_probe.get == FailedProbe(next.at, "Not signed in") && of(acme).failed_probe.get == of(bolt).failed_probe.get);
    // And well again: the note goes, the hold stays, as the reading does not speak of it.
    checkNow(acme, "max 20x", null);
    foreach (company; [acme, bolt])
        assert(of(company).plan.get == "max 20x" && of(company).failed_probe.isNull && company.accounts.holds(company.accounts.get("main"), began) == [hold]);

    // A reading the reading company began before a failure and finished after it. Its own host stores it, late: the
    // failure stays in both companies, the reason in the reading company alone, and later passes change nothing.
    checkNow(acme, null, PRIVATE);
    const lately = next.at;
    checkNow(acme, "late", null, 1500.msecs);
    foreach (company; [acme, bolt])
        assert(of(company).ok && of(company).plan.get == "late" && of(company).checked_at == next.at && of(company).failed_probe.get.at == lately);
    assert(of(acme).failed_probe.get.error == PRIVATE && of(bolt).failed_probe.get.error == FAILED_ELSEWHERE);
    const settled = [acme.accounts.get("main").usage_json.get, bolt.accounts.get("main").usage_json.get];
    foreach (i; 0 .. 2) signIns.share();
    assert([acme.accounts.get("main").usage_json.get, bolt.accounts.get("main").usage_json.get] == settled);
    // The same where no reading had ever succeeded: the first good one comes late, after the failure it was begun before.
    checkNow(acme, null, PRIVATE, Duration.zero, "third");
    const first = next.at;
    foreach (company; [acme, bolt]) assert(!of(company, "third").ok && of(company, "third").checked_at == first);
    checkNow(acme, "first", null, 1500.msecs, "third");
    foreach (company; [acme, bolt])
        assert(of(company, "third").ok && of(company, "third").plan.get == "first" && of(company, "third").failed_probe.get.at == first);
    assert(of(acme, "third").failed_probe.get.error == PRIVATE && of(bolt, "third").failed_probe.get.error == FAILED_ELSEWHERE);

    // Out of order. A failure older than the newest good reading is over: it is told to nobody, and the good reading
    // replaces it where it stood.
    UsageReading reading(SysTime at, string plan, string error)
    {
        UsageReading r;
        r.checked_at = at.timestamp;
        r.ok = !error.length;
        if (r.ok) r.plan = plan;
        else r.error = error;
        return r;
    }

    const second = [acme.accounts.get("second").id, bolt.accounts.get("second").id];
    acme.accounts.setUsage(second[0], reading(began + 1.seconds, null, PRIVATE));
    bolt.accounts.setUsage(second[1], reading(began + 2.seconds, "pro", null));
    signIns.share();
    foreach (company; [acme, bolt])
        assert(of(company, "second").ok && of(company, "second").plan.get == "pro" && of(company, "second").failed_probe.isNull);
    // A good reading that comes after a newer failure does not hide it: each keeps the failure, the reading company in its own words.
    acme.accounts.setUsage(second[0], reading(began + 4.seconds, null, PRIVATE));
    bolt.accounts.setUsage(second[1], reading(began + 3.seconds, "pro 5x", null));
    signIns.share();
    foreach (company; [acme, bolt])
        assert(of(company, "second").ok && of(company, "second").plan.get == "pro 5x" && of(company, "second").failed_probe.get.at == (began + 4.seconds).timestamp);
    assert(of(acme, "second").failed_probe.get.error == PRIVATE && of(bolt, "second").failed_probe.get.error == FAILED_ELSEWHERE);
    // A failure that arrives late, from before the reading an account has, changes nothing there or elsewhere.
    const before = [acme.accounts.get("second").usage_json.get, bolt.accounts.get("second").usage_json.get];
    acme.accounts.setUsage(second[0], reading(began + 2.seconds, null, "Not signed in"));
    signIns.share();
    assert([acme.accounts.get("second").usage_json.get, bolt.accounts.get("second").usage_json.get] == before);

    // Nothing of all this reached an account on another sign-in, and the second company's host never started a client.
    assert(acme.accounts.get("acme-only").usage.isNull && bolt.accounts.get("bolt-only").usage.isNull && atomicLoad(started[1]) == 0);
    assert(!said.canFind!(line => line.canFind("not stored")));
}

/**
 * Keeping each account's usage reading fresh.
 *
 * A reading is taken by asking the account's client, which takes seconds, so each is taken on a thread of
 * its own and comes back through the host's mailbox. The host stores it, which also settles any hold the
 * account was under against what the reading now says.
 */
module headcount.host.usage;

import core.time : Duration, minutes;
import std.algorithm : any;
import std.datetime.systime : Clock, SysTime;
import std.datetime.timezone : UTC;
import std.typecons : Nullable;

import headcount.background : background;
import headcount.agent : Account, backendOf, UsageReading;
import headcount.agent.readings : noReading;
import headcount.company : Company;
import headcount.company.types : AccountId;
import headcount.host.mailbox : Mailbox;

final class UsageWatch
{
    private Company company;
    private Mailbox mail;
    private void delegate(string) log;
    private SysTime[AccountId] asking; // when each reading in progress was begun
    private string[AccountId] failed; // what each account's last reading failed with, said once
    private bool[AccountId] met; // the accounts a reading was started for at least once
    private SysTime due;

    /// How often every account is read.
    Duration every = 10.minutes;

    /// How often while a limit keeps work waiting: one that is lifted early is then soon noticed.
    Duration everyHeld = 2.minutes;

    /// A reading that has not come back in this long is given up, and the account is read again.
    Duration patience = 3.minutes;

    /// Takes a reading of an account. Called on a thread of its own; the account's backend is asked unless something else is put here.
    UsageReading delegate(const Account a, string[string] env, string cwd) read;

    /// Says of an account that another company reads its sign-in, and sees to it that it does. Null when none does.
    /// `asked`: a person wants a new reading, however fresh the last one is.
    bool delegate(const Account a, bool asked) elsewhere;

    this(Company company, Mailbox mail, void delegate(string) log)
    {
        this.company = company;
        this.mail = mail;
        this.log = log;
        read = (const Account a, string[string] env, string cwd) => backendOf(a).reading(a, env, cwd);
    }

    /// How many readings are being taken.
    size_t pending() const => asking.length;

    /// Read every account when it is time to, and at once one that is new or enabled again: no agent runs on it before that.
    void pass(SysTime at)
    {
        foreach (id, begun; asking.dup)
            if (at - begun > patience)
            {
                asking.remove(id);
                log("[host] a usage reading of account " ~ id.toString ~ " never came back; it will be read again");
            }
        if (at < due)
        {
            foreach (a; company.accounts.all)
            {
                if (!a.disabled_at.isNull) met.remove(a.id);
                else if (a.id !in met) refresh(a.name);
            }
            return;
        }
        const held = company.accounts.all.any!(a => a.disabled_at.isNull && company.accounts.holds(a, at).length);
        due = at + (held ? everyHeld : every);
        refresh();
    }

    /// A limit moved: read again within a minute, and not sooner, however often it is said.
    void soon(SysTime at = Clock.currTime(UTC()))
    {
        if (due > at + 1.minutes) due = at + 1.minutes;
    }

    /**
     * Start reading the enabled accounts, or the one named. A disabled account keeps its last reading. An
     * account already being read is not read twice.
     */
    void refresh(string name = null, bool asked = false)
    {
        foreach (account; company.accounts.all)
        {
            if (!account.disabled_at.isNull) met.remove(account.id);
            if (!account.disabled_at.isNull || (name.length && account.name != name)) continue;
            met[account.id] = true;
            if (account.id in asking) continue;
            if (elsewhere !is null && elsewhere(account, asked)) continue;
            const cwd = company.db.context is null ? "." : company.db.context.home;
            string[string] env;
            string refused;
            try env = company.accounts.environment(Nullable!Account(cast() account));
            catch (Exception e) refused = e.msg;
            // A sign-in whose limits are split between accounts is read once for all of them.
            Account[] all = [account];
            auto backend = backendOf(account);
            if (backend.splitsQuota(account.kind))
                foreach (other; company.accounts.all)
                    if (other.id != account.id && other.provider == account.provider && other.disabled_at.isNull && backend.splitsQuota(other.kind)
                        && backend.sharedSignIn(other) == backend.sharedSignIn(account)) all ~= other;
            foreach (a; all) asking[a.id] = Clock.currTime(UTC());
            begin(all, env, cwd, refused);
        }
    }

    // A function of its own: a delegate made in a loop shares the loop's variables with those made on its other
    // rounds, and every reading would then be of the last account.
    private void begin(const Account[] all, string[string] env, string cwd, string refused)
    {
        auto reader = read;
        background({
            UsageReading reading;
            try reading = refused.length ? noReading(refused) : reader(all[0], env, cwd);
            catch (Throwable t) reading = noReading(t.msg);
            mail.send({
                foreach (a; all) took(a.id, backendOf(a).ownPart(a, reading));
            });
        });
    }

    private void took(AccountId id, UsageReading reading)
    {
        asking.remove(id);
        // Why a reading failed is said when it first fails, and again only when the reason changes.
        const why = reading.ok ? null : reading.error.get("no reading");
        if (why != failed.get(id, null))
        {
            if (why.length) log("[host] usage reading of account " ~ id.toString ~ " failed: " ~ why);
            failed[id] = why;
        }
        try company.accounts.setUsage(id, reading);
        catch (Exception e) log("[host] usage check failed: " ~ e.msg);
    }
}

unittest
{
    import core.time : seconds;

    import headcount.agent : AccountKind, QuotaHold;
    import headcount.company : testCompany;
    import headcount.company.accounts : AccountSpec;

    auto company = testCompany();
    scope (exit) company.close();
    foreach (name; ["main", "other", "spare"])
    {
        AccountSpec spec = {name: name, provider: "claude", kind: AccountKind.profile, value: "C:/profiles/" ~ name};
        company.accounts.define(spec);
    }
    company.db.run("UPDATE accounts SET disabled_at='2026-01-01T00:00:00.000Z' WHERE name='spare'");
    auto mail = new Mailbox;
    string[] said;
    auto watch = new UsageWatch(company, mail, (line) { said ~= line; });
    shared int asked;
    watch.read = (const Account a, string[string] env, string cwd) {
        import core.atomic : atomicOp;

        atomicOp!"+="(asked, 1);
        UsageReading r;
        r.ok = true;
        r.checked_at = "2026-12-22T00:00:00.000Z";
        r.plan = "max for " ~ a.name;
        // The host's own company is not named to an account's client.
        assert("HARNESS_HOME" !in env && cwd.length);
        return r;
    };

    // Every enabled account is read when it is due, each once however often it is asked for meanwhile.
    const at = Clock.currTime(UTC());
    watch.pass(at);
    watch.refresh("main");
    watch.pass(at + 1.minutes);
    assert(watch.pending >= 1);
    while (watch.pending)
    {
        mail.wait(5.seconds);
        mail.drain();
    }
    // Each account is given its own reading, not another's.
    assert(asked == company.accounts.all.length - 1 && company.accounts.get("main").usage.get.plan.get == "max for main"
        && company.accounts.get("other").usage.get.plan.get == "max for other" && company.accounts.get("spare").usage.isNull);
    void settle()
    {
        while (watch.pending)
        {
            mail.wait(5.seconds);
            mail.drain();
        }
    }
    // One enabled between two rounds does not wait for the next, and is read once.
    company.db.run("UPDATE accounts SET disabled_at=NULL WHERE name='spare'");
    foreach (i; 0 .. 2)
    {
        watch.pass(at + 2.minutes);
        assert(watch.pending == (i ? 0 : 1));
        settle();
    }
    assert(company.accounts.get("spare").usage.get.plan.get == "max for spare");
    // One that was read before, then disabled and enabled again between two rounds, is read again too.
    company.db.run("UPDATE accounts SET disabled_at='2026-01-01T00:00:00.000Z' WHERE name='main'");
    watch.pass(at + 3.minutes);
    assert(!watch.pending);
    company.db.run("UPDATE accounts SET disabled_at=NULL WHERE name='main'");
    const reads_ = asked;
    foreach (i; 0 .. 2)
    {
        watch.pass(at + 4.minutes);
        assert(watch.pending == (i ? 0 : 1));
        settle();
    }
    assert(asked == reads_ + 1);
    company.db.run("UPDATE accounts SET disabled_at='2026-01-01T00:00:00.000Z' WHERE name='spare'");
    // While a limit stands the accounts are read more often.
    company.accounts.setHolds(company.accounts.get("main").id, [QuotaHold("2999-01-01T00:00:00.000Z", "usage limit reached")]);
    watch.pass(at + 20.minutes);
    settle();
    company.accounts.setHolds(company.accounts.get("main").id, [QuotaHold("2999-01-01T00:00:00.000Z", "usage limit reached")]);
    watch.pass(at + 21.minutes);
    assert(!watch.pending);
    watch.pass(at + 22.minutes);
    assert(watch.pending);
    settle();
    // Two accounts on one sign-in are read once, and each is given its own part.
    AccountSpec both = {name: "agy", provider: "gemini", kind: AccountKind.machine};
    company.accounts.define(both);
    shared int reads;
    auto before = watch.read;
    watch.read = (const Account a, string[string] env, string cwd) {
        import core.atomic : atomicOp;
        import headcount.agent.account : Model;

        atomicOp!"+="(reads, 1);
        UsageReading r;
        r.ok = true;
        r.checked_at = "2026-12-22T00:00:00.000Z";
        r.models = [Model("gemini-4"), Model("claude-x")];
        return r;
    };
    watch.refresh("agy-3p");
    watch.refresh("agy");
    assert(watch.pending == 2);
    while (watch.pending)
    {
        mail.wait(5.seconds);
        mail.drain();
    }
    assert(reads == 1 && company.accounts.get("agy").usage.get.models.length == 1 && company.accounts.get("agy").usage.get.lists("gemini-4")
        && company.accounts.get("agy-3p").usage.get.lists("claude-x"));
    watch.read = before;
    // A limit that moved brings the next reading forward to a minute away, and no nearer.
    watch.soon(at);
    watch.pass(at + 30.seconds);
    assert(!watch.pending);
    watch.pass(at + 61.seconds);
    assert(watch.pending);
    while (watch.pending)
    {
        mail.wait(5.seconds);
        mail.drain();
    }
}

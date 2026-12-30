/**
 * One sign-in used by several companies.
 *
 * The companies one server runs often run their agents on the same sign-in. Its usage is one figure and its
 * limits fall on all of them, so what one company learns of it is given to the others: the newest reading, and
 * every hold. The first company that has the sign-in reads its usage; the others take that reading.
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
        members ~= Member(company, read);
    }

    /// Its agents no longer run here.
    void leave(Company company)
    {
        import std.algorithm : filter;
        import std.array : array;

        members = members.filter!(m => m.company !is company).array;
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

    // What belongs to the company that took a reading stays there: when it first saw each model, and a reading that failed.
    private void store(Held to, UsageReading reading)
    {
        reading.failed_probe.nullify();
        reading.model_first_seen = null;
        try to.member.company.accounts.setUsage(to.account.id, reading, true);
        catch (Exception e) log("[host] " ~ nameOf(to) ~ ": shared usage reading not stored: " ~ e.msg);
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
     * Give every account on a sign-in the newest reading any of them has, and every hold any of them carries.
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

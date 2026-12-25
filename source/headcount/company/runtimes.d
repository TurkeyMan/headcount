/**
 * What a person's next session would run on: the account, its provider and the model, each taken from the
 * person, else from their role, else from the host's defaults. Also the reasoning effort a model accepts.
 */
module headcount.company.runtimes;

import std.algorithm : canFind, find;
import std.datetime.systime : SysTime;
import std.typecons : Nullable;

import vibe.data.serialization : storedAs = name;

import headcount.agent : Account, agentBackend, agentBackends, backendOf, Model, noRuntimeReason, UsageReading;
import headcount.agent.selection : Candidate, Compatibility, freshReading, Offer, QuotaKnowledge, reading, select, Selection;
import headcount.db : DB;
import headcount.company : Company;
import headcount.company.types;

/// What a session would run on. A null account means the host's fallback; a null model, the account's own default.
struct Runtime
{
    Nullable!string model;
    Nullable!Account account;
    string provider;
}

/// A runtime in words: the account and model, and where each comes from.
struct RuntimeExplanation
{
    Nullable!string account;
    string provider, account_source;
    Nullable!string model;
    string model_source;
}

/// Where a session's effort comes from.
enum EffortSource : string
{
    runtime = "runtime", /// nothing asked for one the model accepts: the runtime's own default applies
    session = "session",
    person = "person",
    role = "role",
}

/// The effort a session runs at, and what its model accepts.
struct Effort
{
    Nullable!string value; /// null leaves it to the runtime
    string[] levels;
    Nullable!string default_effort;
    @storedAs("override") Nullable!string onSession; /// set on the session itself
    EffortSource source;
    Nullable!string unsupported; /// an effort that was asked for but that the model does not report
}

/// Nothing can run a new session for this person in this role: the pair they chose cannot run, or nothing the role offers is available.
class RoleAccountUnavailable : HeadcountError
{
    this(string msg, string file = __FILE__, size_t line = __LINE__)
    {
        super(msg, file, line);
    }
}

final class Runtimes
{
    private Company company;

    /// The model set for every session of a provider on this host, by provider. Read from each backend's environment variable.
    string[string] hostModels;

    this(Company company)
    {
        this.company = company;
        takeHostModels();
    }

    /// Look again at the models the server's settings name.
    void takeHostModels()
    {
        import headcount.config : configured;

        hostModels = null;
        foreach (backend; agentBackends)
            if (auto variable = backend.hostModelVariable)
                if (auto model = configured(variable)) hostModels[backend.id] = model;
    }

    private bool fits(Nullable!Account account, string provider, string model)
    {
        return account.isNull ? agentBackend(provider).fits(model) : company.accounts.offers(account.get, model);
    }

    private Nullable!Position roleOf(const Staff s, Nullable!Position position)
    {
        if (!position.isNull) return position;
        auto seats = company.org.seatsOf(s.id);
        return seats.length ? Nullable!Position(seats[0]) : Nullable!Position.init;
    }

    /**
     * What a person's next session would run on. The account is their own, else their role's; with neither, the
     * host's fallback decides the provider. The model is the first of their own and their role's that the account
     * offers: one inherited from elsewhere that belongs to another provider is dropped. An account that stands for
     * one quota of a sign-in always gets a model, since the sign-in's default may not be its own.
     */
    Runtime resolve(const Staff s, Nullable!Position position = Nullable!Position.init)
    {
        const role = roleOf(s, position);
        Runtime r;
        const accountId = !s.account_id.isNull ? s.account_id : role.isNull ? Nullable!AccountId.init : role.get.account_id;
        if (!accountId.isNull) r.account = company.accounts.get(accountId.get);
        r.provider = company.accounts.runtimeOf(r.account.isNull ? company.accounts.fallback : r.account);
        foreach (model; [s.model, role.isNull ? Nullable!string.init : role.get.model])
            if (r.model.isNull && model.get("").length && fits(r.account, r.provider, model.get)) r.model = model;
        if (r.model.isNull && !r.account.isNull && company.accounts.splitsQuota(r.account.get)) r.model = company.accounts.defaultModel(r.account.get);
        return r;
    }

    /**
     * The account and model a new session of this person would get. Their own account and model, when both are
     * set, are used as chosen. Otherwise a seated person gets the best of what their role offers, and someone
     * without a seat gets nothing here: their runtime is resolved when the session runs. Throws
     * `RoleAccountUnavailable` when the chosen pair cannot run or nothing the role offers is available.
     */
    Nullable!Selection selectFor(const Staff s, Nullable!Position position, AccountId exclude = AccountId.init)
    {
        import std.algorithm : any, filter, map;
        import std.array : array, join;
        import std.datetime.systime : Clock;
        import std.datetime.timezone : UTC;

        // A disabled account is never chosen, and a setting that names one fails in the open rather than being remapped.
        const why = refusal(s, position);
        if (why.length && (position.isNull || !s.account_id.isNull))
            throw new RoleAccountUnavailable("cannot start @" ~ s.handle ~ (position.isNull ? "" : " in " ~ position.get.slug) ~ ": " ~ why);
        if (position.isNull) return Nullable!Selection.init;
        const at = Clock.currTime(UTC());
        if (!s.account_id.isNull && s.model.get("").length) return Nullable!Selection(chosen(s, position.get, company.accounts.get(s.account_id.get), s.model.get, at));

        const offered = company.roles.choices(position);
        auto accounts = company.accounts.all.filter!(a => (s.account_id.isNull || a.id == s.account_id.get) && a.id != exclude).array;
        Offer ownDefault(const Account a) => Offer(a.id, company.accounts.defaultModel(a).get(""));
        Offer[] role;
        if (offered.pairs.length || offered.models.length)
        {
            foreach (pair; offered.pairs)
            {
                if (pair.model.length) role ~= Offer(pair.account_id, pair.model);
                else
                    foreach (a; accounts)
                        if (a.id == pair.account_id) role ~= ownDefault(a);
            }
            role ~= offered.models.map!(m => Offer(AccountId.init, m)).array;
        }
        else role = accounts.map!(a => ownDefault(a)).array;

        // A person's own model or account is always used. What the role offers is the default for someone with no
        // setting of their own, never a limit on one who has; where the role lists their model, its accounts for it are preferred.
        bool onTheirs(Offer o) => s.account_id.isNull || !o.account || o.account == s.account_id.get;
        Offer[] offers;
        if (s.model.get("").length)
        {
            offers = role.filter!(o => o.model == s.model.get && onTheirs(o)).array;
            if (!offers.length) offers = accounts.map!(a => Offer(a.id, s.model.get)).array;
        }
        else offers = !s.account_id.isNull && !role.any!(o => onTheirs(o)) ? accounts.map!(a => ownDefault(a)).array : role;

        long[AccountId] active;
        foreach (live; company.db.list!Session("SELECT * FROM sessions WHERE status IN ('queued','running','idle')"))
        {
            Nullable!AccountId on = live.account_id;
            if (on.isNull)
            {
                const runtime = resolve(company.org.staff(live.staff_id), live.position_id.isNull ? Nullable!Position.init : Nullable!Position(company.org.position(live.position_id.get)));
                const account = runtime.account.isNull ? company.accounts.fallback : runtime.account;
                if (!account.isNull) on = account.get.id;
            }
            if (!on.isNull) active[on.get]++;
        }

        auto selection = select(offers, accounts, active, at, true);
        if (selection.choice.isNull)
        {
            const passed = selection.excluded.map!(x => x.account ~ "/" ~ x.model.get("provider default") ~ ": " ~ x.reason).join("; ");
            const detail = passed.length ? passed
                : !s.account_id.isNull || s.model.get("").length ? "the requested account or model has no eligible match in this role"
                : offered.pairs.length || offered.models.length ? "no accounts for the configured models" : "no account reports an available default model";
            throw new RoleAccountUnavailable(selection.reason ~ " for " ~ position.get.slug ~ ": " ~ detail);
        }
        return Nullable!Selection(selection);
    }

    /**
     * A seated person's own account and model are one choice, used as chosen: outside the role's list and
     * without ranking. A held or used-up account is no reason to refuse it; the session waits. Only proof that
     * the pair cannot run refuses it: a model of another provider, or a fresh reading that shows the account
     * signed out or lists models without this one. A missing or old reading refuses nothing.
     */
    private Selection chosen(const Staff s, const Position position, const Account account, string model, SysTime at)
    {
        noreturn cannot(string why)
        {
            throw new RoleAccountUnavailable("cannot start @" ~ s.handle ~ " in " ~ position.slug ~ " on " ~ model ~ " with " ~ account.name ~ ": " ~ why);
        }

        if (auto why = noRuntimeReason(account)) cannot(why);
        if (!company.accounts.offers(account, model))
            cannot(backendOf(account).catalogueKeyed ? model ~ " is not a model this account offers" : model ~ " is not a " ~ account.provider ~ " model; choose a model this account offers");
        const fresh = freshReading(account, at);
        if (!fresh.isNull && !fresh.get.ok && fresh.get.error.get("") == "Not signed in") cannot("account " ~ account.name ~ " is not signed in; sign it in or choose another account");
        if (!fresh.isNull && fresh.get.ok && fresh.get.models.length && !fresh.get.lists(model))
            cannot(account.name ~ "'s current model list does not include " ~ model ~ "; choose a model it offers");
        const last = reading(account);
        Candidate choice = {account: cast(Account) account, model: Nullable!string(model), compatibility: !last.isNull && last.get.ok && last.get.lists(model) ? Compatibility.reported : Compatibility.unknown,
            quota: QuotaKnowledge.unknown, note: "explicit choice"};
        if (!last.isNull && !last.get.checked.isNull)
        {
            import headcount.db : timestamp;

            choice.checked_at = last.get.checked.get.timestamp;
        }
        Selection selection = {explicit: true, choice: Nullable!Candidate(choice),
            reason: "Account and model chosen for @" ~ s.handle ~ "; used as chosen, without automatic selection. A held or exhausted account makes it wait"};
        return selection;
    }

    /**
     * Why a session that takes its account from the person or role cannot start; null when it can. Their account
     * is disabled or cannot run sessions, or they name none and the host's fallback is disabled with nothing
     * enabled to take its place. Another account is never substituted for one that was named.
     */
    string refusal(const Staff s, Nullable!Position position = Nullable!Position.init)
    {
        const accountId = !s.account_id.isNull ? s.account_id : position.isNull ? Nullable!AccountId.init : position.get.account_id;
        if (!accountId.isNull)
        {
            const named = company.accounts.get(accountId.get);
            if (named.disabled)
                return "account " ~ named.name ~ " is disabled" ~ (named.disabled_reason.get("").length ? " (" ~ named.disabled_reason.get ~ ")" : "")
                    ~ "; choose an enabled account for @" ~ s.handle;
            if (auto why = noRuntimeReason(named))
                return "account " ~ named.name ~ " cannot run agent sessions (" ~ why ~ "); choose an account that can run agents for @" ~ s.handle;
            return null;
        }
        if (!company.accounts.fallback.isNull) return null;
        auto disabled = company.accounts.disabledFallback;
        return disabled.isNull ? null
            : "the default account " ~ disabled.get.name ~ " is disabled and no enabled default account exists; give @" ~ s.handle ~ " an enabled account";
    }

    /**
     * What "default" comes to, in words, for a person, for a role, or for a fresh worker in a role. A model nobody
     * set is the one set for the whole host, else the account's own default, named when the account has reported it.
     */
    RuntimeExplanation explain(Nullable!Staff s, Nullable!Position position = Nullable!Position.init)
    {
        const role = s.isNull ? position : roleOf(s.get, position);
        Nullable!Account own, fromRole;
        if (!s.isNull && !s.get.account_id.isNull) own = company.accounts.get(s.get.account_id.get);
        else if (!role.isNull && !role.get.account_id.isNull) fromRole = company.accounts.get(role.get.account_id.get);
        auto account = !own.isNull ? own : !fromRole.isNull ? fromRole : company.accounts.fallback;

        RuntimeExplanation e;
        e.provider = company.accounts.runtimeOf(account);
        if (!account.isNull) e.account = account.get.name;
        e.account_source = !own.isNull ? "set on this person" : !fromRole.isNull ? "from the " ~ role.get.title ~ " role" : "the default account";

        bool usable(Nullable!string model)
        {
            return model.get("").length && fits(account, e.provider, model.get);
        }

        if (!s.isNull && usable(s.get.model))
        {
            e.model = s.get.model;
            e.model_source = "set on this person";
        }
        else if (!role.isNull && usable(role.get.model))
        {
            e.model = role.get.model;
            e.model_source = "from the " ~ role.get.title ~ " role";
        }
        else if (auto host = e.provider in hostModels)
        {
            e.model = *host;
            e.model_source = "set for the whole host";
        }
        else
        {
            if (!account.isNull) e.model = company.accounts.defaultModel(account.get);
            e.model_source = (account.isNull ? "the account" : account.get.name) ~ "'s own default";
        }
        return e;
    }

    // ── effort ──

    // The model an effort applies to, and what the account's catalogue says of it. A model nobody named is the
    // host's, unless the session was told to use the backend's own default, else the account's; its abilities are never guessed.
    private Nullable!Model catalogued(Nullable!Account account, Nullable!string model, string provider, bool backendDefault, out string id)
    {
        auto reading = account.isNull ? Nullable!UsageReading.init : company.accounts.usage(account.get);
        if (!model.isNull) id = model.get;
        else if (!backendDefault && provider in hostModels) id = hostModels[provider];
        else if (!reading.isNull)
        {
            if (!reading.get.default_model.isNull) id = reading.get.default_model.get;
            else
            {
                auto marked = reading.get.models.find!(m => m.isDefault);
                if (marked.length) id = marked[0].id;
            }
        }
        if (reading.isNull || id is null) return Nullable!Model.init;
        auto entry = reading.get.models.find!(m => m.id == id);
        return entry.length ? Nullable!Model(entry[0]) : Nullable!Model.init;
    }

    /// Whether the model a session would run reports this effort.
    bool effortSupported(Nullable!Account account, Nullable!string model, string effort, string provider = null, bool backendDefault = false)
    {
        if (provider is null) provider = company.accounts.runtimeOf(account);
        string id;
        auto entry = catalogued(account, model, provider, backendDefault, id);
        return !entry.isNull && entry.get.effort_levels.canFind(effort);
    }

    /// Refuse an effort the model does not report. A null effort is always accepted. `provider` is needed only without an account.
    void checkEffort(Nullable!Account account, Nullable!string model, Nullable!string effort, string provider = null, bool backendDefault = false)
    {
        if (effort.isNull) return;
        if (provider is null) provider = company.accounts.runtimeOf(account);
        string id;
        auto entry = catalogued(account, model, provider, backendDefault, id);
        if (!effortSupported(account, model, effort.get, provider, backendDefault))
            fail(`Effort "` ~ effort.get ~ `" is not reported for ` ~ (id is null ? "the current model" : id) ~ (account.isNull ? "" : " on " ~ account.get.name) ~ ".");
    }

    /**
     * The effort a session of this person would run at on an account and model: the session's own, else the
     * person's, else the one their role sets for that account and model. One the model does not report is not
     * used and is named as unsupported.
     */
    Effort effort(const Staff person, Nullable!Position position, Nullable!Account account, Nullable!string model, string provider,
        Nullable!string onSession = Nullable!string.init, bool backendDefault = false)
    {
        string id;
        auto entry = catalogued(account, model, provider, backendDefault, id);
        Nullable!string fromRole;
        if (!position.isNull && !account.isNull)
            foreach (pair; position.get.workerPairs)
            {
                const pairModel = pair.model.length ? pair.model : company.accounts.defaultModel(account.get).get(null);
                if (pair.account_id == account.get.id && pairModel == id && id !is null) fromRole = pair.effort;
            }
        const requested = !onSession.isNull ? onSession : !person.effort.isNull ? person.effort : fromRole;

        Effort e;
        e.onSession = onSession;
        if (!entry.isNull)
        {
            e.levels = entry.get.effort_levels.dup;
            e.default_effort = entry.get.default_effort;
        }
        if (!requested.isNull && e.levels.canFind(requested.get)) e.value = requested;
        else e.unsupported = requested;
        e.source = e.value.isNull ? EffortSource.runtime : !onSession.isNull ? EffortSource.session
            : !person.effort.isNull ? EffortSource.person : EffortSource.role;
        return e;
    }

    /// The effort for a person's explained runtime, before any session pins its settings.
    Effort preview(const Staff person, RuntimeExplanation explained)
    {
        auto seats = company.org.seatsOf(person.id);
        return effort(person, seats.length ? Nullable!Position(seats[0]) : Nullable!Position.init,
            explained.account.isNull ? Nullable!Account.init : Nullable!Account(company.accounts.get(explained.account.get)), explained.model, explained.provider);
    }
}

unittest
{
    import std.conv : to;
    import std.exception : collectExceptionMsg;

    import vibe.data.json : deserializeJson, parseJsonString;

    import headcount.agent : AccountKind;
    import headcount.db : now;
    import headcount.company : testCompany, testPosition;
    import headcount.company.accounts : AccountSpec;
    import headcount.company.org : Hire;

    alias S = Nullable!string;
    auto company = testCompany();
    scope (exit) company.db.close();
    company.runtimes.hostModels = null;
    company.accounts.hostAccount = null;
    company.accounts.registerMachineSignIns();
    const claude = company.accounts.get("claude"), codex = company.accounts.get("codex");
    company.accounts.setUsage(claude.id, deserializeJson!UsageReading(parseJsonString(`{"ok":true,"checked_at":"` ~ now() ~ `","default_model":"opus-5",
        "models":[{"id":"opus-5","effort_levels":["low","high"],"default_effort":"high"},{"id":"haiku-5"}]}`)));
    auto coder = company.testPosition("coder", "Coder", PositionId.init, "worker");
    auto ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder"));
    Nullable!Staff who(string handle) => Nullable!Staff(company.org.staff(handle));

    // With nothing set, the host's fallback decides the provider and the account's own default names the model.
    auto r = company.runtimes.resolve(ada);
    assert(r.account.isNull && r.provider == "claude" && r.model.isNull && company.runtimes.refusal(ada) is null);
    assert(company.runtimes.explain(who("ada")) == RuntimeExplanation(S("claude"), "claude", "the default account", S("opus-5"), "claude's own default"));
    company.runtimes.hostModels["claude"] = "haiku-5";
    assert(company.runtimes.explain(who("ada")).model_source == "set for the whole host" && company.runtimes.explain(who("ada")).model.get == "haiku-5");

    // The role's account and model apply; a model of another provider is dropped once the person names their own account.
    company.db.run("UPDATE positions SET account_id=?, model='gpt-5.5' WHERE id=?", codex.id, coder);
    r = company.runtimes.resolve(company.org.staff("ada"));
    assert(r.account.get.name == "codex" && r.provider == "codex" && r.model.get == "gpt-5.5");
    assert(company.runtimes.explain(who("ada")) == RuntimeExplanation(S("codex"), "codex", "from the Coder role", S("gpt-5.5"), "from the Coder role"));
    company.db.run("UPDATE staff SET account_id=?, model='opus-5' WHERE handle='ada'", claude.id);
    r = company.runtimes.resolve(company.org.staff("ada"));
    assert(r.account.get.name == "claude" && r.model.get == "opus-5");
    company.db.run("UPDATE staff SET model=NULL WHERE handle='ada'");
    assert(company.runtimes.resolve(company.org.staff("ada")).model.isNull); // the role's Codex model does not follow onto a Claude account
    assert(company.runtimes.explain(Nullable!Staff.init, Nullable!Position(company.org.position("coder"))).account.get == "codex");

    // A named account that is disabled refuses the start; it is never swapped for another.
    company.db.run("UPDATE accounts SET disabled_at=?, disabled_reason='billing' WHERE id=?", now(), claude.id);
    assert(company.runtimes.refusal(company.org.staff("ada")) == "account claude is disabled (billing); choose an enabled account for @ada");
    company.db.run("UPDATE staff SET account_id=NULL WHERE handle='ada'");
    company.db.run("UPDATE positions SET account_id=NULL, model=NULL WHERE id=?", coder);
    assert(company.runtimes.refusal(company.org.staff("ada")) == "the default account claude is disabled and no enabled default account exists; give @ada an enabled account");
    company.db.run("UPDATE accounts SET disabled_at=NULL, disabled_reason=NULL WHERE id=?", claude.id);
    assert(company.runtimes.refusal(company.org.staff("ada")) is null);

    // Effort is accepted only when the account's catalogue reports it for the model.
    const account = Nullable!Account(company.accounts.get("claude"));
    company.runtimes.hostModels = null;
    company.runtimes.checkEffort(account, S("opus-5"), S("low"));
    company.runtimes.checkEffort(account, S.init, S("high")); // the account's default model
    company.runtimes.checkEffort(account, S("haiku-5"), S.init);
    assert(collectExceptionMsg(company.runtimes.checkEffort(account, S("haiku-5"), S("low"))) == `Effort "low" is not reported for haiku-5 on claude.`);
    assert(collectExceptionMsg(company.runtimes.checkEffort(Nullable!Account.init, S.init, S("low"), "codex")) == `Effort "low" is not reported for the current model.`);
    assert(company.runtimes.effortSupported(account, S("opus-5"), "low") && !company.runtimes.effortSupported(account, S("haiku-5"), "low"));

    // The session's effort wins over the person's, which wins over the role's pair; an unreported one is named and not used.
    company.db.run(`UPDATE positions SET worker_model_pairs=? WHERE id=?`, `[{"account_id":` ~ account.get.id.to!string ~ `,"account":"claude","model":"opus-5","effort":"low"}]`, coder);
    const role = Nullable!Position(company.org.position("coder"));
    auto e = company.runtimes.effort(company.org.staff("ada"), role, account, S("opus-5"), "claude");
    assert(e.value.get == "low" && e.source == EffortSource.role && e.levels == ["low", "high"] && e.default_effort.get == "high" && e.unsupported.isNull);
    company.db.run("UPDATE staff SET effort='max' WHERE handle='ada'");
    e = company.runtimes.effort(company.org.staff("ada"), role, account, S("opus-5"), "claude");
    assert(e.value.isNull && e.source == EffortSource.runtime && e.unsupported.get == "max");
    e = company.runtimes.effort(company.org.staff("ada"), role, account, S("opus-5"), "claude", S("high"));
    assert(e.value.get == "high" && e.source == EffortSource.session && e.onSession.get == "high");
    assert(company.runtimes.preview(company.org.staff("ada"), company.runtimes.explain(who("ada"))).levels == ["low", "high"]);
}

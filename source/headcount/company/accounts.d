/**
 * The account registry: the sign-ins and API keys sessions run on, what each last reported, and the holds on those
 * that hit a usage limit. Vendor rules come from the account's agent backend.
 */
module headcount.company.accounts;

import std.algorithm : any, canFind, filter, map, sort, uniq;
import std.array : array, join;
import std.datetime.systime : Clock, SysTime;
import std.datetime.timezone : UTC;
import std.typecons : Nullable;

import vibe.data.json : Json, serializeToJson, serializeToJsonString;

import headcount.agent;
import headcount.agent.history : recordUsage;
import headcount.db : DB, found, now, parseTime;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.types : AccountId, Entity, Position, StaffId, StaffKind, WorkerModelPair, fail, slugify;

/// An account to register or change. A null leaves that part of an existing account as it is.
struct AccountSpec
{
    string name;
    Nullable!string provider;
    Nullable!AccountKind kind;
    Nullable!string value; /// a profile directory, or the name of the environment variable that holds an API key
    Nullable!string note, default_model; /// an empty default model clears it
    Nullable!string plan; /// an empty plan clears it
    Nullable!double plan_usd_month;

    private bool changesSignIn() const
    {
        return !provider.isNull || !kind.isNull || !value.isNull || !plan.isNull || !plan_usd_month.isNull;
    }

    private bool changesAnything() const
    {
        return changesSignIn || !note.isNull || !default_model.isNull;
    }
}

/// The explicit settings that select an account. It cannot be disabled while a person or role names it.
struct AccountReferences
{
    string[] staff, positions, sessions;
}

/// An account after a change, with the live sessions still running on it.
struct AccountChange
{
    Account account;
    string[] live_sessions;
}

/// A model the pickers offer: which accounts list it, and how much it ran lately.
struct ModelOption
{
    import vibe.data.serialization : embedNullable;

    string id, name, provider;
    string[] accounts;
    long uses;
    @embedNullable Nullable!(string[][string]) effort_by_account; /// the efforts each account reports for it
}

/// An account and model that ran together lately.
struct RecentPair
{
    AccountId account_id;
    string model;
}

/// What the model pickers show. Read from each account's last catalogue: opening a picker asks no provider.
struct ModelOptions
{
    string since;
    RecentPair[] recentPairs;
    string[] agy_accounts; /// records of a sign-in split by quota: a change of model or effort keeps the session
    string[][string] agy_same_sign_in; /// for each of those, the records that share its sign-in
    ModelOption[] models;
}

final class Accounts
{
    private Company company;
    private DB db;

    /// The account sessions use when nothing names one, by name; empty for this machine's own sign-in. Set from HARNESS_ACCOUNT.
    string hostAccount;

    /**
     * Set while this server shares the company's sign-ins with other companies. Admission there relies on the latest
     * successful reading, so a failed probe is noted beside it rather than replacing it.
     */
    bool keepSuccessfulUsage;

    this(Company company)
    {
        import std.process : environment;

        this.company = company;
        db = company.db;
        hostAccount = environment.get("HARNESS_ACCOUNT", "");
    }

    // ── lookup ──

    Account get(AccountId id)
    {
        return db.derive("account", {
            auto a = db.one!Account("SELECT * FROM accounts WHERE id=?", id);
            if (a.isNull) fail("No such account: " ~ id.toString ~ ". See account_list.");
            return resolved(a.get);
        }, id);
    }

    /**
     * The environment an account's client is run in: this process's, without what names the host's own company,
     * with what the account needs to sign in. None, for the machine's own sign-in.
     */
    string[string] environment(const Nullable!Account account)
    {
        import std.algorithm : startsWith;
        import std.process : environment;
        import std.uni : toUpper;

        string[string] env;
        foreach (name, value; environment.toAA)
            if (!name.toUpper.startsWith("HARNESS_") && !name.toUpper.startsWith("HEADCOUNT_")) env[name] = value;
        if (!account.isNull && noRuntimeReason(account.get) is null) backendOf(account.get).environment(account.get, env);
        // A key kept for an account that runs no sessions is the host's alone: no agent's processes are given it.
        foreach (other; all)
            if (other.kind == AccountKind.apiKey && other.value.length && noRuntimeReason(other) !is null)
                foreach (name; env.keys)
                {
                    version (Windows) const same = name.toUpper == other.value.toUpper;
                    else const same = name == other.value;
                    if (same) env.remove(name);
                }
        return env;
    }

    Account get(string name)
    {
        return db.derive("account named", {
            auto a = db.one!Account("SELECT * FROM accounts WHERE name=?", name);
            if (a.isNull) fail("No such account: " ~ name ~ ". See account_list.");
            return resolved(a.get);
        }, name);
    }

    Account[] all()
    {
        return db.derive("accounts", () => db.list!Account("SELECT * FROM accounts ORDER BY name").map!(a => resolved(a)).array);
    }

    // A companion record shares its primary's sign-in and plan, and is disabled whenever its primary is.
    private Account resolved(Account a)
    {
        a = backendOf(a).sanitized(a);
        if (a.parent_account_id.isNull) return a;
        const primary = db.one!Account("SELECT * FROM accounts WHERE id=?", a.parent_account_id.get).get;
        a.kind = primary.kind;
        a.value = primary.value;
        a.plan = primary.plan;
        a.plan_usd_month = primary.plan_usd_month;
        if (!a.disabled)
        {
            a.disabled_at = primary.disabled_at;
            a.disabled_reason = primary.disabled_reason;
        }
        return a;
    }

    /// An account named as an explicit choice: a person's, a role's, a session's. One that is disabled or cannot run sessions is refused, never substituted.
    Account usable(T)(T reference) if (is(const T == const AccountId) || is(T == string))
    {
        const a = get(reference);
        if (a.disabled)
            fail("Account " ~ a.name ~ " is disabled" ~ reasonOf(a) ~ ". Choose an enabled account, or re-enable it with account_define disabled=false.");
        if (auto why = noRuntimeReason(a))
            fail("Account " ~ a.name ~ " cannot run agent sessions: " ~ why ~ ". Choose an account that can run agents.");
        return a;
    }

    private static string reasonOf(const Account a)
    {
        return a.disabled_reason.get("").length ? " (" ~ a.disabled_reason.get ~ ")" : "";
    }

    /// The account sessions use when nothing names one: the host's named account, else this machine's own sign-in. A disabled one is skipped.
    Nullable!Account fallback()
    {
        if (hostAccount.length)
        {
            auto named = db.one!Account("SELECT * FROM accounts WHERE name=? AND disabled_at IS NULL", hostAccount);
            if (!named.isNull && backendOf(named.get).hostDefault) return named;
        }
        foreach (b; agentBackends)
            if (b.hostDefault) return db.one!Account("SELECT * FROM accounts WHERE provider=? AND kind='default' AND disabled_at IS NULL ORDER BY id LIMIT 1", b.id);
        return Nullable!Account.init;
    }

    /// The disabled account that would otherwise be the fallback; null when there is none.
    Nullable!Account disabledFallback()
    {
        foreach (b; agentBackends)
            if (b.hostDefault)
                return db.one!Account("SELECT * FROM accounts WHERE disabled_at IS NOT NULL AND (name=? OR (provider=? AND kind='default')) ORDER BY id LIMIT 1",
                    hostAccount, b.id);
        return Nullable!Account.init;
    }

    /// What to log at start when the host's named account cannot be used, so that falling back to another is never silent. Null when it can.
    string fallbackWarning()
    {
        auto named = hostAccount.length ? db.one!Account("SELECT * FROM accounts WHERE name=?", hostAccount) : Nullable!Account.init;
        if (named.isNull) return null;
        const a = named.get, noRuntime = noRuntimeReason(a);
        if (!a.disabled && noRuntime is null) return null;
        auto substitute = fallback();
        return "HARNESS_ACCOUNT names account " ~ a.name ~ ", which " ~ (a.disabled ? "is disabled" ~ reasonOf(a) : "cannot run sessions (" ~ noRuntime ~ ")") ~ ". "
            ~ (substitute.isNull ? "No enabled default account exists, so sessions with no account of their own cannot start."
                : "Sessions with no account of their own use " ~ substitute.get.name ~ " instead.");
    }

    // ── registering ──

    /**
     * Register an account, or change one. An account keeps its provider, its kind of credential, and whether it can
     * run agents: people, roles, sessions and history name it by ID, so none of those may change under them.
     */
    Account define(AccountSpec p)
    {
        import std.file : mkdirRecurse;
        import std.path : buildPath;
        import std.regex : ctRegex, matchFirst;
        import std.string : strip;
        import std.utf : byCodeUnit;

        return db.tx({
            auto existing = stored(p.name);
            const name = existing.isNull ? slugify(p.name) : existing.get.name;
            if (!existing.isNull && !existing.get.parent_account_id.isNull && p.changesSignIn)
                fail(backendOf(existing.get).configureOnPrimary(get(existing.get.parent_account_id.get).name));

            const provider = p.provider.get(existing.isNull ? "claude" : existing.get.provider);
            auto backend = agentBackend(provider);
            if (backend is null) fail(`provider is "claude", "codex" or "gemini"`);
            const kind = p.kind.get(existing.isNull ? backend.defaultKind : existing.get.kind);
            if (!existing.isNull)
            {
                const e = existing.get, was = backendOf(e);
                if (e.provider != provider)
                    fail("Account " ~ e.name ~ " is a " ~ was.label ~ " account; register a new account for " ~ backend.label ~ ".");
                if (was.runnable(e.kind) != backend.runnable(kind))
                    fail("Account " ~ e.name ~ " " ~ (was.runnable(e.kind) ? "runs agents" : "lists models only") ~ "; register a new account to change that.");
                if (was.credential(e.kind) != backend.credential(kind))
                    fail("Account " ~ e.name ~ " uses " ~ was.credential(e.kind) ~ "; register a new account to change that.");
            }

            string value = p.value.get(!existing.isNull && existing.get.kind == kind ? existing.get.value : "").strip;
            final switch (kind)
            {
            case AccountKind.machine:
                value = "";
                break;
            case AccountKind.profile:
                if (!value.length) value = buildPath(company.context.accountsDir, name);
                break;
            case AccountKind.apiKey:
                backend.checkKind(kind);
                if (value.matchFirst(ctRegex!`^[A-Za-z_][A-Za-z0-9_]*$`).empty)
                    fail("For api_key_env, give the NAME of an environment variable (e.g. " ~ backend.exampleKeyVariable
                        ~ "), not the key itself. Keys are never stored in Headcount.");
                break;
            }

            Account target = existing.isNull ? Account.init : existing.get;
            target.provider = provider;
            target.kind = kind;
            Nullable!string defaultModel = p.default_model.isNull ? target.default_model
                : p.default_model.get.strip.length ? Nullable!string(p.default_model.get.strip) : Nullable!string.init;
            if (!defaultModel.isNull)
            {
                auto reading = existing.isNull ? Nullable!UsageReading.init : usage(get(existing.get.id));
                if (defaultModel.get.byCodeUnit.length > 200 || !backend.acceptsDefaultModel(target, defaultModel.get, reading))
                    fail("Default model must belong to the selected runtime");
                if (!backend.runnable(kind)) fail(backend.noDefaultModel);
            }

            auto plan = PlanSetting(target.plan, target.plan_usd_month);
            if (!p.plan.isNull || !p.plan_usd_month.isNull)
                plan = backend.checkPlan(kind, p.plan.get(target.plan.get("")), p.plan_usd_month.isNull ? target.plan_usd_month : p.plan_usd_month);

            if (existing.isNull) backend.checkRegistration(db, name, kind);
            if (kind == AccountKind.profile) mkdirRecurse(value);
            if (existing.isNull)
            {
                db.insertAccount(name, provider, kind, value, p.note.get(""), now(), defaultModel);
                if (!plan.plan.isNull) db.run("UPDATE accounts SET plan=?, plan_usd_month=? WHERE name=?", plan.plan, plan.usd_month, name);
                backend.registered(db, get(name));
            }
            else
            {
                const e = existing.get;
                backend.repointed(db, e, kind, value);
                // A reading belongs to the sign-in it was taken from.
                db.run("UPDATE accounts SET kind=?, value=?, note=?, default_model=?, plan=?, plan_usd_month=?, usage_json=? WHERE id=?", kind, value,
                    p.note.get(e.note), defaultModel, plan.plan, plan.usd_month, e.kind == kind && e.value == value ? e.usage_json : Nullable!string.init, e.id);
            }
            return get(name);
        });
    }

    // The stored account a definition names: by its exact name, else by the name it would be registered under.
    private Nullable!Account stored(string name)
    {
        import std.string : strip, toLower;

        auto a = db.one!Account("SELECT * FROM accounts WHERE name=?", name.strip.toLower);
        return a.isNull ? db.one!Account("SELECT * FROM accounts WHERE name=?", slugify(name)) : a;
    }

    /// Register or change an account and, when asked, disable or re-enable it, as one change.
    AccountChange manage(StaffId by, AccountSpec p, Nullable!bool disabled = Nullable!bool.init, Nullable!string disabledReason = Nullable!string.init)
    {
        return db.tx({
            auto existing = stored(p.name);
            const account = !existing.isNull && !p.changesAnything ? get(existing.get.id) : define(p);
            if (disabled.isNull && disabledReason.isNull) return AccountChange(account);
            return setDisabled(by, account.id, disabled.get(account.disabled), disabledReason.get(""));
        });
    }

    /// Every installation starts with this machine's own sign-in registered for each backend that sessions fall back to.
    void registerMachineSignIns()
    {
        foreach (b; agentBackends)
            if (b.hostDefault) registerMachineSignIn(b);
    }

    /// Register this machine's own sign-in for a backend, unless one is registered. Returns the new account's name, or null.
    string registerMachineSignIn(const AgentBackend b)
    {
        import std.exception : collectException;

        return db.tx({
            if (db.get("SELECT 1 FROM accounts WHERE provider=? AND kind='default'", b.id).found) return null;
            bool free(string name)
            {
                return !db.get("SELECT 1 FROM accounts WHERE name=?", name).found && collectException(b.checkRegistration(db, name, AccountKind.machine)) is null;
            }

            string name;
            foreach (candidate; b.machineAccountNames)
                if (!name.length && free(candidate)) name = candidate;
            for (int n = 1; !name.length; n++)
            {
                const spare = b.spareMachineAccountName(n);
                if (spare is null) return null;
                if (free(spare)) name = spare;
            }
            define(AccountSpec(name: name, provider: Nullable!string(b.id), kind: Nullable!AccountKind(AccountKind.machine),
                note: Nullable!string(b.machineSignInNote)));
            return name;
        });
    }

    /// Give sign-ins registered before companion records existed the companions they lack.
    void backfillCompanions()
    {
        db.tx({
            foreach (b; agentBackends)
                foreach (r; b.backfillCompanions(db))
                    company.events.emit(Emit(type: "account.companion_name", entity: company.refer(r.primary.id),
                        summary: "Registered " ~ r.name ~ " for " ~ r.primary.name ~ " because " ~ r.usual ~ " is already in use."));
        });
    }

    // ── disabling and removing ──

    AccountReferences references(AccountId id)
    {
        AccountReferences r;
        r.staff = db.all("SELECT handle FROM staff WHERE account_id=? AND status!='retired' ORDER BY handle", id).map!(s => "@" ~ s["handle"].get!string).array;
        r.positions = db.list!Position("SELECT * FROM positions WHERE deleted_at IS NULL ORDER BY slug")
            .filter!(p => p.account_id == id || p.workerPairs.any!(pair => pair.account_id == id)).map!(p => p.slug).array;
        r.sessions = db.all("SELECT id FROM sessions WHERE account_id=? AND status IN ('queued','running','idle') ORDER BY id", id)
            .map!(s => "S-" ~ s["id"].get!long.text).array;
        return r;
    }

    /**
     * Disable or re-enable an account. A disabled account stays in the registry with its sessions, usage and spend
     * attributed to it; nothing selects it, its usage is no longer probed, and explicit choices of it are refused.
     * Disabling waits until no person or role names it; live sessions already on it are reported and left to finish.
     */
    AccountChange setDisabled(StaffId by, AccountId id, bool disabled, string reason = "")
    {
        import std.string : strip;

        reason = reason.strip;
        return db.tx({
            const a = db.one!Account("SELECT * FROM accounts WHERE id=?", get(id).id).get;
            if (!disabled && !a.parent_account_id.isNull)
            {
                const primary = get(a.parent_account_id.get);
                if (primary.disabled) fail("Enable " ~ primary.name ~ " before enabling " ~ a.name ~ ".");
            }
            // Disabling a primary disables its companions with it, so what names them counts too.
            auto refs = references(a.id);
            foreach (companion; db.list!Account("SELECT * FROM accounts WHERE parent_account_id=? AND disabled_at IS NULL", a.id))
            {
                const more = references(companion.id);
                refs.staff ~= more.staff;
                refs.positions ~= more.positions;
                refs.sessions ~= more.sessions;
            }
            auto result()
            {
                return AccountChange(get(a.id), disabled ? refs.sessions : null);
            }

            if (disabled == a.disabled)
            {
                if (disabled && reason.length && reason != a.disabled_reason.get("")) db.run("UPDATE accounts SET disabled_reason=? WHERE id=?", reason, a.id);
                return result();
            }
            if (disabled && (refs.staff.length || refs.positions.length))
                fail("Account " ~ a.name ~ " is still named by "
                    ~ [refs.staff.length ? "staff " ~ refs.staff.join(", ") : "", refs.positions.length ? "positions " ~ refs.positions.join(", ") : ""]
                        .filter!(part => part.length).join(" and ")
                    ~ `. Clear those settings (staff_set account="", position_define account="" or remove its worker_model_pairs) before disabling it.`);

            db.run("UPDATE accounts SET disabled_at=?, disabled_reason=? WHERE id=?", disabled ? Nullable!string(now()) : Nullable!string.init,
                disabled && reason.length ? Nullable!string(reason) : Nullable!string.init, a.id);
            const actor = by ? "@" ~ company.org.staff(by).handle : "The host";
            company.events.emit(Emit(type: disabled ? "account.disabled" : "account.enabled", entity: company.refer(a.id), actor: by,
                summary: !disabled ? actor ~ " re-enabled account " ~ a.name ~ "."
                    : actor ~ " disabled account " ~ a.name ~ (reason.length ? ": " ~ reason : "") ~ ". It is kept as history and no longer selected."
                        ~ (refs.sessions.length ? " Live sessions on it finish as they are: " ~ refs.sessions.join(", ") ~ "." : ""),
                payload: Json(["account": Json(a.name), "account_id": a.id.toJson, "reason": reason.length ? Json(reason) : Json(null),
                    "live_sessions": serializeToJson(refs.sessions)])));
            return result();
        });
    }

    // The sessions not ended that run on an account, or that a switch or a handover will move to it.
    private long[] needing(AccountId id)
    {
        return db.all(`SELECT id FROM sessions WHERE status IN ('queued','running','idle') AND (account_id=? OR CASE WHEN json_valid(switch_json)
            THEN ? IN (json_extract(switch_json,'$.pending.account_id'), json_extract(switch_json,'$.handover.account_id')) END)`, id, id).map!(s => s["id"].get!long).array;
    }

    /**
     * Remove an account and its companions. Usage history is kept under the account's name; people and roles that named
     * it fall back to their defaults, and sessions that have ended are kept without it. Refused while a session that has
     * not ended is on it or about to move to it, which would go on with another account unasked, or not at all.
     */
    void remove(string name)
    {
        db.tx({
            const primary = get(name);
            if (!primary.parent_account_id.isNull) fail(backendOf(primary).removeWithPrimary(get(primary.parent_account_id.get).name));
            auto going = db.list!Account("SELECT * FROM accounts WHERE parent_account_id=?", primary.id) ~ primary;
            const live = going.map!(a => needing(a.id)).join.sort.uniq.map!(id => "S-" ~ id.text).array;
            if (live.length)
                fail("Account " ~ primary.name ~ " is still used by " ~ (live.length > 1 ? "sessions " : "session ") ~ live.join(", ")
                    ~ ". Switch " ~ (live.length > 1 ? "them" : "it") ~ " to another account or end " ~ (live.length > 1 ? "them" : "it") ~ " first.");
            foreach (a; going)
            {
                // History stays, detached, so that it is not taken for that of a later account of the same name.
                db.run("UPDATE usage_samples SET account_id=NULL WHERE account_id=?", a.id);
                db.run("UPDATE usage_resets SET account_id=NULL WHERE account_id=?", a.id);
                foreach (role; db.list!Position("SELECT * FROM positions WHERE account_id=? OR json_valid(worker_model_pairs)", a.id))
                {
                    auto pairs = role.workerPairs.filter!(pair => pair.account_id != a.id).array;
                    if (role.account_id == a.id) db.run("UPDATE positions SET account_id=NULL, model=NULL WHERE id=?", role.id);
                    if (pairs.length != role.workerPairs.length)
                        db.run("UPDATE positions SET worker_model_pairs=? WHERE id=?", serializeToJsonString(pairs), role.id);
                }
                db.run("UPDATE staff SET account_id=NULL WHERE account_id=?", a.id);
                db.run("UPDATE sessions SET account_id=NULL WHERE account_id=?", a.id);
                db.run("DELETE FROM accounts WHERE id=?", a.id);
            }
        });
    }

    // ── usage and holds ──

    /// An account's last reading as people and selection should see it: its catalogue as the backend presents it, and the plan the account names.
    Nullable!UsageReading usage(const Account a)
    {
        import std.format : format;

        auto reading = a.usage;
        if (reading.isNull) return reading;
        auto backend = backendOf(a);
        auto u = reading.get;
        u.models = backend.catalogue(u.models);
        // A backend that reports no plan of its own shows the one set on the account.
        auto plan = backend.plan(a);
        if (!plan.isNull) u.plan = plan.get.custom ? format("Custom plan ($%.2f/month)", plan.get.usd_month) : plan.get.label;
        return Nullable!UsageReading(u);
    }

    /// Store a reading and settle each hold against it. A reading `observedElsewhere`, from another company's probe of the same sign-in is stored only: that company keeps the history and raises the alerts.
    void setUsage(AccountId id, UsageReading reading, bool observedElsewhere = false)
    {
        db.tx({
            const account = get(id);
            auto previous = usage(account);
            const before = previous.isNull ? UsageReading.init : previous.get;
            auto holds = before.holds;
            // An older successful reading must not release a hold a newer one confirmed.
            if (holds.length && reading.ok && before.ok && !reading.checked.isNull && !before.checked.isNull && reading.checked.get < before.checked.get) return;
            // Nor does a failure that comes late say anything of a reading, or of a failure, that is newer than it.
            if (!reading.ok && !reading.checked.isNull)
            {
                const noted = before.failed_probe.isNull ? Nullable!SysTime.init : parseTime(before.failed_probe.get.at);
                if ((!before.checked.isNull && reading.checked.get < before.checked.get) || (!noted.isNull && reading.checked.get < noted.get)) return;
            }
            // And a good reading that comes late, from before a failure the account already has, does not hide that failure: it
            // stays noted beside the reading, in the words the account had it in. Whoever stores a reading, the account's own
            // host or what shares one company's reading with another, goes through here.
            if (reading.ok)
            {
                Nullable!FailedProbe had;
                if (!before.ok && before.checked_at.length) had = FailedProbe(before.checked_at, before.error.get("probe failed"));
                else if (before.ok && !before.failed_probe.isNull) had = FailedProbe(before.failed_probe.get.at, before.failed_probe.get.error);
                const tried = had.isNull ? Nullable!SysTime.init : parseTime(had.get.at);
                if (tried.isNull || reading.checked.isNull || tried.get <= reading.checked.get) had.nullify();
                reading.failed_probe = had;
            }
            holds = holds.map!(hold => reconcile(hold, previous, reading)).filter!(hold => !hold.isNull).map!(hold => hold.get).array;

            if (keepSuccessfulUsage && !reading.ok && before.ok)
            {
                auto kept = account.usage.get;
                kept.setHolds(holds);
                kept.failed_probe = FailedProbe(reading.checked_at.length ? reading.checked_at : now(), reading.error.get("probe failed"));
                db.run("UPDATE accounts SET usage_json=?, usage_at=? WHERE id=?", kept.toJson, now(), id);
                return;
            }

            // A model that appears after the first catalogue is dated; those there from the start are not.
            Nullable!string[string] firstSeen = cast(Nullable!string[string]) before.model_first_seen.dup;
            if (!firstSeen.length && before.ok)
                foreach (m; before.models) firstSeen[m.id] = Nullable!string.init;
            const seenAt = firstSeen.length ? Nullable!string(now()) : Nullable!string.init;
            if (reading.ok)
                foreach (m; reading.models)
                    if (m.id.length && m.id !in firstSeen) firstSeen[m.id] = seenAt;
            reading.model_first_seen = firstSeen;
            reading.setHolds(holds);

            if (!observedElsewhere)
                foreach (reset; recordUsage(db, account, reading))
                {
                    import std.format : format;

                    company.events.emit(Emit(type: "account.usage_reset", entity: company.refer(account.id), urgent: true, notify: company.org.directors,
                        payload: Json(["reset_id": reset.id.toJson, "window_key": Json(reset.window_key), "unused_pct": Json(100 - reset.previous_used_pct),
                            "detected_at": Json(reset.detected_at)]),
                        summary: format("%s: %s quota reset early, observed between %s and %s. Previously %g%% used (%g%% unused). Current usage %g%%; next reset %s. Spare quota may be available.",
                            account.name, reset.label, reset.previous_sampled_at, reset.detected_at, reset.previous_used_pct, 100 - reset.previous_used_pct,
                            reset.used_pct, reset.resets_at.get("unknown"))));
                }
            db.run("UPDATE accounts SET usage_json=?, usage_at=? WHERE id=?", reading.toJson, now(), id);
        });
    }

    /// The holds on an account that have not passed yet.
    QuotaHold[] holds(const Account a, SysTime at = Clock.currTime(UTC()))
    {
        auto reading = a.usage;
        return reading.isNull ? null : reading.get.holds(at);
    }

    /// The hold that keeps a model waiting on an account; null when it is free to run. Without a model, any hold may apply.
    Nullable!QuotaHold pause(const Account a, string model = null, SysTime at = Clock.currTime(UTC()))
    {
        return backendOf(a).applicable(holds(a, at), model);
    }

    /// Replace the holds on an account. They are kept with its reading, so the UI can show them.
    void setHolds(AccountId id, QuotaHold[] holds)
    {
        auto reading = get(id).usage.get(UsageReading.init);
        reading.setHolds(holds);
        db.run("UPDATE accounts SET usage_json=? WHERE id=?", reading.toJson, id);
    }

    // ── models ──

    /// Whether an account offers a model.
    bool offers(const Account a, string model)
    {
        return backendOf(a).offers(a, model, usage(a));
    }

    /// The model an account's sessions get when nothing names one: the one set on it, else what its reading says; null when unknown.
    Nullable!string defaultModel(const Account a)
    {
        if (!a.default_model.isNull) return a.default_model;
        auto reading = usage(a);
        if (reading.isNull) return Nullable!string.init;
        auto named = reading.get.defaultModel;
        if (!named.isNull || !backendOf(a).splitsQuota(a.kind)) return named;
        // A record that stands for one quota of a sign-in may not hold the sign-in's default: its first plain model serves.
        foreach (m; reading.get.models)
            if (m.alias_of.isNull) return Nullable!string(m.id);
        return Nullable!string.init;
    }

    /// Whether an account stands for one quota of a sign-in that has several, so that the sign-in's default model may not be its own.
    bool splitsQuota(const Account a)
    {
        return backendOf(a).splitsQuota(a.kind);
    }

    /// The provider whose sessions run on an account; with no account, the one sessions fall back to. Fails for an account that cannot run sessions.
    string runtimeOf(Nullable!Account account)
    {
        if (account.isNull)
        {
            foreach (b; agentBackends)
                if (b.hostDefault) return b.id;
            assert(0, "no backend serves as the host default");
        }
        if (auto why = noRuntimeReason(account.get)) fail("Account " ~ account.get.name ~ " cannot run agent sessions: " ~ why ~ ".");
        return account.get.provider;
    }

    /**
     * The provider a model named without an account runs on: the one whose runnable accounts list it, else what its
     * name implies. Null when several providers' accounts run it, in which case the account must be named. A model
     * listed only by accounts that cannot run sessions is refused rather than guessed at by name. With `byNameOnly`,
     * accounts whose catalogue rather than a model's name decides what they offer are left out.
     */
    string providerOf(string model, bool byNameOnly = false)
    {
        auto listing = all().filter!(a => !(byNameOnly && backendOf(a).catalogueKeyed) && usage(a).get(UsageReading.init).lists(model)).array;
        string[] runnable;
        foreach (a; listing)
            if (noRuntimeReason(a) is null && !runnable.canFind(a.provider)) runnable ~= a.provider;
        if (runnable.length) return runnable.length == 1 ? runnable[0] : null;
        if (listing.length)
            fail(model ~ " is listed only by " ~ listing.map!(a => a.name).join(", ") ~ ", which cannot run agent sessions: " ~ noRuntimeReason(listing[0]) ~ ".");
        return providerByName(model);
    }

    // ── showing ──

    /// The models the accounts that run sessions offer, the most used over the last week first.
    ModelOptions modelOptions(SysTime at)
    {
        import core.time : days;
        import std.algorithm : sort;

        import headcount.db : timestamp;

        ModelOptions o = {since: (at - 7.days).timestamp};
        static struct Used
        {
            string runtime, model;
            Nullable!AccountId account_id;
            long uses;
        }

        auto used = db.list!Used("SELECT runtime, model, account_id, COUNT(*) uses FROM ledger WHERE at>=? AND at<=? AND model IS NOT NULL
            GROUP BY runtime, model, account_id ORDER BY MAX(at) DESC, account_id, model", o.since, at.timestamp);
        long[string] counts;
        foreach (u; used) counts[u.runtime ~ ":" ~ u.model] += u.uses;

        auto accounts = all.filter!(a => backendOf(a).runnable(a.kind)).array;
        Nullable!UsageReading[AccountId] readings;
        size_t[string] listed; // "provider:model" → its place in o.models
        foreach (a; accounts)
        {
            readings[a.id] = view(a).usage;
            if (readings[a.id].isNull) continue;
            foreach (m; readings[a.id].get.models)
            {
                // A combined ID is redundant on this account only: another may offer it as its only form of that model.
                if (!m.id.length || !m.alias_of.isNull) continue;
                const key = a.provider ~ ":" ~ m.id;
                if (key !in listed)
                {
                    listed[key] = o.models.length;
                    o.models ~= ModelOption(m.id, m.name.get("").length ? m.name.get : m.id, a.provider, null, counts.get(key, 0));
                }
                auto row = &o.models[listed[key]];
                if (!row.accounts.canFind(a.name)) row.accounts ~= a.name;
                if (m.effort_levels.length)
                {
                    auto efforts = row.effort_by_account.get(null);
                    efforts[a.name] = m.effort_levels.dup;
                    row.effort_by_account = efforts;
                }
            }
        }
        bool lists(const Account a, string key) => key in listed && o.models[listed[key]].accounts.canFind(a.name);

        foreach (u; used)
        {
            if (u.account_id.isNull) continue;
            const key = u.runtime ~ ":" ~ u.model;
            auto ran = accounts.filter!(a => a.id == u.account_id.get);
            if (ran.empty) continue;
            Account account = ran.front;
            // A turn recorded on the record of a split sign-in that does not carry this model ran through its sibling.
            if (!backendOf(account).routes(account, u.model, readings[account.id]))
            {
                const primary = account.parent_account_id.get(account.id);
                auto sibling = accounts.filter!(a => a.parent_account_id.get(a.id) == primary && lists(a, key));
                if (sibling.empty) continue;
                account = sibling.front;
            }
            if (account.provider == u.runtime && lists(account, key)) o.recentPairs ~= RecentPair(account.id, u.model);
        }

        auto split = accounts.filter!(a => backendOf(a).splitsQuota(a.kind)).array;
        o.agy_accounts = split.map!(a => a.name).array;
        foreach (a; split)
            o.agy_same_sign_in[a.name] = split.filter!(b => backendOf(b).sharedSignIn(b) == backendOf(a).sharedSignIn(a)).map!(b => b.name).array;
        o.models.sort!((a, b) => a.uses != b.uses ? a.uses > b.uses : a.id != b.id ? a.id < b.id : a.provider < b.provider);
        return o;
    }

    AccountView view(const Account a)
    {
        auto backend = backendOf(a);
        const noRuntime = backend.noRuntimeReason(a.kind);
        AccountView v;
        v.id = a.id;
        v.name = a.name;
        v.provider = a.provider;
        v.kind = a.kind;
        v.value = a.value;
        v.note = a.note;
        v.default_model = a.default_model;
        v.runnable = noRuntime is null;
        if (noRuntime !is null) v.no_runtime_reason = noRuntime;
        v.disabled = a.disabled;
        v.disabled_at = a.disabled_at;
        v.disabled_reason = a.disabled_reason;
        v.sign_in = backend.signIn(a);
        v.plan = backend.plan(a);
        v.usage = usage(a);
        backend.describe(a, v, a.parent_account_id.isNull ? null : get(a.parent_account_id.get).name);
        return v;
    }
}

private string text(long n)
{
    import std.conv : to;

    return n.to!string;
}

unittest
{
    import core.time : hours, minutes;
    import std.datetime : Clock, UTC;
    import std.exception : collectExceptionMsg;
    import headcount.db : P, timestamp;
    import headcount.company : testCompany, testPosition;
    import headcount.company.org : Hire;

    auto company = testCompany();
    scope (exit) company.db.close();
    auto accounts = company.accounts;
    accounts.hostAccount = "";
    const boss = company.org.hire(Hire(handle: "boss", kind: StaffKind.human)).id;

    AccountSpec spec(string name, string provider = null, string kind = null, string value = null)
    {
        AccountSpec s;
        s.name = name;
        if (provider.length) s.provider = provider;
        if (kind.length) s.kind = cast(AccountKind) kind;
        if (value.length) s.value = value;
        return s;
    }

    // A fresh installation registers this machine's own sign-ins, once.
    accounts.registerMachineSignIns();
    accounts.registerMachineSignIns();
    assert(accounts.all.map!(a => a.name).array == ["claude", "codex"] && accounts.get("codex").note == "This machine's own Codex sign-in");
    assert(accounts.fallback.get.name == "claude" && accounts.fallbackWarning is null && accounts.runtimeOf(Nullable!Account.init) == "claude");
    assert(collectExceptionMsg(accounts.get("nope")) == "No such account: nope. See account_list.");

    // An API-key account stores the name of a variable, never a key.
    auto team = accounts.define(spec("Team B", "claude", "api_key_env", "ANTHROPIC_API_KEY_TEAM_B"));
    assert(team.name == "team-b" && team.kind == AccountKind.apiKey && accounts.view(team).sign_in == "set ANTHROPIC_API_KEY_TEAM_B where the host runs");
    assert(collectExceptionMsg(accounts.define(spec("leak", "claude", "api_key_env", "sk-ant-123")))
        == "For api_key_env, give the NAME of an environment variable (e.g. ANTHROPIC_API_KEY_TEAM_B), not the key itself. Keys are never stored in Headcount.");
    assert(collectExceptionMsg(accounts.define(spec("x", "codex", "api_key_env", "KEY"))).canFind("Codex accounts are a sign-in"));
    assert(collectExceptionMsg(accounts.define(spec("x", "mistral"))) == `provider is "claude", "codex" or "gemini"`);

    // An account keeps its provider and its kind of credential.
    assert(collectExceptionMsg(accounts.define(spec("team-b", "codex"))) == "Account team-b is a Claude Code account; register a new account for Codex.");
    auto key = accounts.define(spec("gkey", "gemini", null, "GEMINI_KEY"));
    assert(key.kind == AccountKind.apiKey && !accounts.view(key).runnable);
    assert(collectExceptionMsg(accounts.define(spec("gkey", null, "default"))) == "Account gkey lists models only; register a new account to change that.");
    assert(collectExceptionMsg(accounts.define(spec("gkey", null, "config_dir", "profiles/g"))) == "Account gkey uses a Gemini API key; register a new account to change that.");
    assert(collectExceptionMsg(accounts.usable("gkey")).canFind("cannot run agent sessions"));

    // A default model must be one the account's backend could run.
    AccountSpec withModel = spec("claude");
    withModel.default_model = " opus-5 ";
    assert(accounts.define(withModel).default_model.get == "opus-5" && accounts.defaultModel(accounts.get("claude")).get == "opus-5");
    withModel.default_model = "gpt-6";
    assert(collectExceptionMsg(accounts.define(withModel)) == "Default model must belong to the selected runtime");
    withModel = spec("gkey");
    withModel.default_model = "gemini-4";
    assert(collectExceptionMsg(accounts.define(withModel)) == "Gemini API-key accounts have no default model: no agent session runs on them.");
    withModel = spec("claude");
    withModel.default_model = "";
    assert(accounts.define(withModel).default_model.isNull);

    // This machine's Antigravity sign-in takes the next free name, and comes as two records sharing one sign-in and plan.
    assert(accounts.registerMachineSignIn(agentBackend("gemini")) == "gemini" && accounts.registerMachineSignIn(agentBackend("gemini")) is null);
    auto third = accounts.get("gemini-3p");
    auto thirdView = accounts.view(third);
    assert(thirdView.quota_bucket.get == "3p" && thirdView.parent_account.get == "gemini" && thirdView.sign_in == "agy login" && thirdView.runnable);
    AccountSpec plan = spec("gemini");
    plan.plan = "ai-pro";
    assert(accounts.view(accounts.define(plan)).plan.get.label == "Google AI Pro" && accounts.get("gemini-3p").plan.get == "ai-pro");
    assert(collectExceptionMsg(accounts.define(spec("gemini-3p", null, "config_dir", "p"))) == "Configure the Antigravity sign-in and Google plan on gemini.");
    plan = spec("claude");
    plan.plan = "ai-pro";
    assert(collectExceptionMsg(accounts.define(plan)) == "Only Antigravity sign-ins have a Google plan.");
    assert(collectExceptionMsg(accounts.remove("gemini-3p")) == "Remove gemini to remove both Antigravity quota accounts.");

    // Disabling waits until nothing names the account; companions go with their primary.
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    const coder = testPosition(company, "coder", "Coder", kind: "worker");
    company.db.run("UPDATE staff SET account_id=? WHERE id=?", team.id, ada);
    company.db.run("UPDATE positions SET worker_model_pairs=? WHERE id=?", serializeToJsonString([WorkerModelPair(team.id, "team-b", "opus-5")]), coder);
    assert(accounts.references(team.id) == AccountReferences(["@ada"], ["coder"], null));
    assert(collectExceptionMsg(accounts.setDisabled(boss, team.id, true)) == "Account team-b is still named by staff @ada and positions coder. "
        ~ `Clear those settings (staff_set account="", position_define account="" or remove its worker_model_pairs) before disabling it.`);
    company.db.run("UPDATE staff SET account_id=NULL WHERE id=?", ada);
    company.db.run("UPDATE positions SET worker_model_pairs=NULL WHERE id=?", coder);
    auto off = accounts.manage(boss, spec("team-b"), Nullable!bool(true), Nullable!string(" rotated "));
    assert(off.account.disabled && off.account.disabled_reason.get == "rotated");
    assert(company.db.get("SELECT summary FROM events WHERE type='account.disabled'")["summary"] == "@boss disabled account team-b: rotated. It is kept as history and no longer selected.");
    assert(collectExceptionMsg(accounts.usable(team.id)) == "Account team-b is disabled (rotated). Choose an enabled account, or re-enable it with account_define disabled=false.");
    assert(!accounts.setDisabled(StaffId.init, team.id, false).account.disabled);
    accounts.setDisabled(boss, accounts.get("gemini").id, true);
    assert(accounts.get("gemini-3p").disabled && collectExceptionMsg(accounts.setDisabled(boss, third.id, false)) == "Enable gemini before enabling gemini-3p.");
    accounts.setDisabled(boss, accounts.get("gemini").id, false);

    // The host's named account is the fallback while it can be used; otherwise the start log says what is used instead.
    accounts.hostAccount = "codex";
    assert(accounts.fallback.get.name == "codex" && accounts.runtimeOf(accounts.fallback) == "codex");
    accounts.setDisabled(boss, accounts.get("codex").id, true, "expired");
    assert(accounts.fallback.get.name == "claude"
        && accounts.fallbackWarning == "HARNESS_ACCOUNT names account codex, which is disabled (expired). Sessions with no account of their own use claude instead.");
    accounts.setDisabled(boss, accounts.get("codex").id, false);
    accounts.hostAccount = "";

    // Readings: the first catalogue is undated, later arrivals are dated, and a model's provider follows who lists it.
    const at = Clock.currTime(UTC());
    UsageReading reading(string[] models, double used = 10)
    {
        UsageReading r;
        r.ok = true;
        r.checked_at = at.timestamp;
        r.models = models.map!(m => Model(m)).array;
        r.windows = [UsageWindow(Nullable!string("weekly"), Nullable!long.init, "Weekly", Nullable!double(used), Nullable!string((at + 5.hours).timestamp))];
        return r;
    }

    const claude = accounts.get("claude").id;
    accounts.setUsage(claude, reading(["opus-5"]));
    auto next = reading(["opus-5", "fable-5"]);
    next.checked_at = (at + 1.minutes).timestamp;
    accounts.setUsage(claude, next);
    auto seen = accounts.usage(accounts.get(claude)).get.model_first_seen;
    assert(seen["opus-5"].isNull && !seen["fable-5"].isNull && accounts.offers(accounts.get(claude), "fable-5") && !accounts.offers(accounts.get(claude), "gpt-6"));
    assert(accounts.providerOf("fable-5") == "claude" && accounts.providerOf("gpt-9") == "codex" && accounts.providerOf("llama") is null);
    accounts.setUsage(key.id, reading(["zeta-only"]));
    assert(collectExceptionMsg(accounts.providerOf("zeta-only")).canFind("is listed only by gkey, which cannot run agent sessions"));
    assert(accounts.providerOf("zeta-only", true) is null);

    // A hold survives readings that still show the limit, and a newer reading below it lifts it.
    accounts.setHolds(claude, [QuotaHold((at + 5.hours).timestamp, "weekly limit")]);
    assert(accounts.pause(accounts.get(claude)).get.reason == "weekly limit");
    // A hold on the Opus window keeps Opus waiting, not Sonnet; one the runtime could not classify keeps everything.
    accounts.setHolds(claude, [QuotaHold((at + 5.hours).timestamp, "opus limit", Nullable!(QuotaHold.Quota)(QuotaHold.Quota(0, ["claude:seven_day_opus"])))]);
    assert(!accounts.pause(accounts.get(claude), "claude-opus-5").isNull && accounts.pause(accounts.get(claude), "claude-sonnet-5").isNull && !accounts.pause(accounts.get(claude)).isNull);
    accounts.setHolds(claude, [QuotaHold((at + 5.hours).timestamp, "refused", Nullable!(QuotaHold.Quota)(QuotaHold.Quota(0, ["claude:model:Opus"], false, true)))]);
    assert(!accounts.pause(accounts.get(claude), "claude-sonnet-5").isNull);
    accounts.setHolds(claude, [QuotaHold((at + 5.hours).timestamp, "weekly limit")]);
    auto exhausted = reading(["opus-5", "fable-5"], 100);
    exhausted.checked_at = (at - 1.minutes).timestamp;
    accounts.setUsage(claude, exhausted); // older than the stored reading: ignored
    assert(accounts.usage(accounts.get(claude)).get.windows[0].used_pct.get == 10 && !accounts.pause(accounts.get(claude)).isNull);
    company.db.run("UPDATE accounts SET usage_json=json_set(usage_json,'$.checked_at',?) WHERE id=?", (at - 10.minutes).timestamp, claude);
    exhausted.checked_at = (at - 2.minutes).timestamp;
    accounts.setUsage(claude, exhausted);
    assert(accounts.pause(accounts.get(claude)).get.quota.get.keys == ["weekly"]);
    auto freed = reading(["opus-5", "fable-5"], 30);
    freed.checked_at = (at - 1.minutes).timestamp;
    accounts.setUsage(claude, freed);
    assert(accounts.pause(accounts.get(claude)).isNull && accounts.usage(accounts.get(claude)).get.paused_until.isNull);

    // The pickers offer what the account lists, the model that ran lately first, and pair it with the account it ran on.
    company.db.run("INSERT INTO staff (handle, name, kind, status, created_at) VALUES ('picker','Picker','agent','active',?)", now());
    const picker = company.db.get("SELECT id FROM staff WHERE handle='picker'")["id"].get!long;
    company.db.run("INSERT INTO sessions (staff_id, status, created_at, updated_at) VALUES (?,'idle',?,?)", picker, now(), now());
    const ran = company.db.get("SELECT MAX(id) id FROM sessions")["id"].get!long;
    foreach (model; ["fable-5", "fable-5", "gone-1"])
        company.db.run("INSERT INTO ledger (session_id, staff_id, account_id, at, runtime, model) VALUES (?,?,?,?,'claude',?)", ran, picker, claude, (at - 1.hours).timestamp, model);
    company.db.run("INSERT INTO ledger (session_id, staff_id, account_id, at, runtime, model) VALUES (?,?,?,?,'claude','opus-5')", ran, picker, claude, (at - 720.hours).timestamp);
    const offered = accounts.modelOptions(at);
    const mine = offered.models.filter!(m => m.accounts.canFind(accounts.get(claude).name)).array;
    assert(mine.map!(m => m.id).array == ["fable-5", "opus-5"] && mine[0].uses == 2 && mine[1].uses == 0 && mine[0].provider == "claude");
    assert(offered.recentPairs == [RecentPair(claude, "fable-5")] && offered.since == (at - 168.hours).timestamp);

    // While sign-ins are shared, a failed probe is noted beside the last good reading instead of replacing it.
    accounts.keepSuccessfulUsage = true;
    UsageReading failed;
    failed.error = "timeout";
    accounts.setUsage(claude, failed);
    auto kept = accounts.usage(accounts.get(claude)).get;
    assert(kept.ok && kept.failed_probe.get.error == "timeout" && kept.models.length == 2);
    // A failure that comes late changes nothing: one from before the good reading, or from before the failure already noted.
    const stored = accounts.get(claude).usage_json;
    failed.error = "late";
    foreach (when; [kept.checked.get - 1.minutes, kept.checked.get + 1.minutes / 2])
    {
        failed.checked_at = when.timestamp;
        accounts.setUsage(claude, failed);
        assert(accounts.get(claude).usage_json == stored);
    }
    // A newer one is noted in its place, with the time it was tried.
    failed.checked_at = (at + 1.hours).timestamp;
    accounts.setUsage(claude, failed);
    kept = accounts.usage(accounts.get(claude)).get;
    assert(kept.ok && kept.failed_probe.get.error == "late" && kept.failed_probe.get.at == failed.checked_at);
    accounts.keepSuccessfulUsage = false;
    accounts.setUsage(claude, failed);
    assert(!accounts.usage(accounts.get(claude)).get.ok);
    // A good reading that comes late, from before that failure, does not hide it: the failure stays noted beside it.
    auto slow = reading(["opus-5", "fable-5"]);
    accounts.setUsage(claude, slow);
    kept = accounts.usage(accounts.get(claude)).get;
    assert(kept.ok && kept.checked_at == slow.checked_at && kept.failed_probe.get == FailedProbe(failed.checked_at, "late"));
    // One taken after the failure has nothing to keep.
    slow.checked_at = (at + 2.hours).timestamp;
    accounts.setUsage(claude, slow);
    assert(accounts.usage(accounts.get(claude)).get.ok && accounts.usage(accounts.get(claude)).get.failed_probe.isNull);

    // Removing an account detaches its history and clears every setting that named it.
    company.db.run("UPDATE staff SET account_id=? WHERE id=?", claude, ada);
    company.db.run("UPDATE positions SET account_id=?, model='opus-5', worker_model_pairs=? WHERE id=?", claude,
        serializeToJsonString([WorkerModelPair(claude, "claude", "opus-5"), WorkerModelPair(team.id, "team-b", "opus-5")]), coder);
    // Not while a session is on it. One that has ended is kept without it.
    company.db.run("INSERT INTO sessions (staff_id, status, account_id, created_at, updated_at) VALUES (?,'idle',?,?,?)", ada, claude, now(), now());
    const session = company.db.get("SELECT MAX(id) n FROM sessions")["n"].get!long;
    assert(collectExceptionMsg(accounts.remove("claude")) == "Account claude is still used by session S-" ~ session.text
        ~ ". Switch it to another account or end it first.");
    assert(company.org.position(coder).account_id.get == claude);
    company.db.run("UPDATE sessions SET status='done' WHERE id=?", session);
    accounts.remove("claude");
    assert(company.db.get("SELECT COUNT(*) n FROM sessions WHERE id=? AND account_id IS NULL", session)["n"].get!long == 1);
    auto role = company.org.position(coder);
    assert(role.account_id.isNull && role.model.isNull && role.workerPairs.map!(p => p.account).array == ["team-b"]);
    assert(company.org.staff(ada).account_id.isNull && company.db.get("SELECT COUNT(*) n FROM usage_samples WHERE account_id IS NULL AND account_name='claude'")["n"].get!long > 0);
    // A companion goes with its primary, and what is on it counts for both.
    company.db.run("UPDATE sessions SET status='queued', account_id=? WHERE id=?", accounts.get("gemini-3p").id, session);
    assert(collectExceptionMsg(accounts.remove("gemini")).canFind("Account gemini is still used by session"));
    // One session that is on the one and about to move to the other is named once.
    company.db.run("UPDATE sessions SET switch_json=? WHERE id=?", Json(["pending": Json(["account_id": Json(accounts.get("gemini").id.value)])]).toString, session);
    assert(collectExceptionMsg(accounts.remove("gemini")).canFind("by session S-" ~ session.text ~ ". Switch it"));
    company.db.run("UPDATE sessions SET status='failed' WHERE id=?", session);
    accounts.remove("gemini");
    assert(accounts.all.map!(a => a.name).array == ["codex", "gkey", "team-b"] && accounts.fallback.isNull);
}

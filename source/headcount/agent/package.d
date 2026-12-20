/**
 * Agent backends. A backend is one vendor's way of running an agent: its sign-ins, its model catalogue and, in the
 * host, its sessions. The rest of the server holds no vendor names; it asks the backend that an account's
 * `provider` selects. To add a vendor, subclass `AgentBackend` and list it in `agentBackends`.
 */
module headcount.agent;

import std.typecons : Nullable;

public import headcount.agent.account;
public import headcount.agent.profile : nativeProfile, profileDir;
import headcount.db : DB;

abstract class AgentBackend
{
    /// The value of `accounts.provider` that selects this backend.
    abstract string id() const;

    /// The backend's name as shown to people.
    abstract string label() const;

    // ── sign-ins ──

    /// The sign-in kind a new account gets when none is named.
    AccountKind defaultKind() const
    {
        return AccountKind.machine;
    }

    /// Refuse a sign-in kind this backend has no accounts of.
    void checkKind(AccountKind kind) const
    {
    }

    /// What kind of credential a sign-in kind is, in words. An account cannot move between two that differ.
    string credential(AccountKind kind) const
    {
        return "a sign-in";
    }

    /// The command a person runs to sign an account in.
    abstract string signIn(const Account a) const;

    /// Where this backend's client keeps its sign-in and sessions for an account with no directory of its own.
    string defaultProfileDir() const
    {
        import std.path : buildPath;
        import headcount.agent.profile : userHome;

        return buildPath(userHome, "." ~ id);
    }

    /// An example name for the environment variable an API-key account reads its key from.
    string exampleKeyVariable() const
    {
        import std.uni : toUpper;

        return id.toUpper ~ "_API_KEY_TEAM_B";
    }

    // ── running sessions ──

    /// Why an account that signs in this way cannot run agent sessions, or null when it can.
    string noRuntimeReason(AccountKind kind) const
    {
        return null;
    }

    final bool runnable(AccountKind kind) const
    {
        return noRuntimeReason(kind) is null;
    }

    /// Whether sessions that name no account may fall back to one of this backend's.
    bool hostDefault() const
    {
        return false;
    }

    /// The environment variable that sets a model for every session of this backend on the host, or null.
    string hostModelVariable() const
    {
        return null;
    }

    // ── quota ──

    /**
     * The family of models one usage window counts, when it counts only some of them: "opus" for a window
     * of Opus use. Null for a window on the whole account.
     */
    Nullable!string windowFamily(string windowKey) const
    {
        return Nullable!string.init;
    }

    /// Whether a usage window is kept per model. A reading of such a window cannot, alone, be tied to a refusal.
    bool perModel(string windowKey) const
    {
        return !windowFamily(windowKey).isNull;
    }

    /**
     * The hold that keeps a model waiting on an account of this backend, or null when it may run. A hold on
     * windows that count other models does not apply. Without a model, any hold may.
     */
    final Nullable!QuotaHold applicable(const QuotaHold[] holds, string model) const
    {
        import std.algorithm : filter;
        import std.array : array;
        import headcount.agent.account : longest;

        bool applies(const QuotaHold hold)
        {
            if (hold.quota.isNull || hold.quota.get.unclassified || !model.length || !hold.quota.get.keys.length) return true;
            foreach (key; hold.quota.get.keys)
                if (counts(key, model)) return true;
            return false;
        }

        return longest(holds.filter!(h => applies(h)).array);
    }

    /// Whether a usage window counts a model: a window on the whole account counts every model, one on a family only that family's.
    final bool counts(string windowKey, string model) const
    {
        import std.algorithm : any, splitter;
        import std.string : toLower;

        const family = windowFamily(windowKey);
        return family.isNull || model.toLower.splitter!(c => !(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9')).any!(part => part == family.get);
    }

    /// Whether a used-up window keeps a model from running. Without a model, a family's window may apply, so it does.
    bool guards(const UsageReading u, string windowKey, string model) const
    {
        return !model.length || counts(windowKey, model);
    }

    /// Whether a window of this key is reported without a length.
    bool undated(string windowKey) const
    {
        return false;
    }

    /// Whether an untouched window is reported at 0% with no reset time, so that it has no cycle to pace yet.
    bool untouchedHasNoReset() const
    {
        return false;
    }

    /**
     * The weekly limits a reading puts on a model. Without a rule that ties each weekly window to the models
     * it counts, a reading that has any cannot be applied.
     */
    WeeklyLimits weeklyLimits(const UsageReading u, string model) const
    {
        import std.algorithm : any;

        return u.windows.any!(w => w.weekly) ? WeeklyLimits(null, "weekly model applicability is ambiguous") : WeeklyLimits.init;
    }

    /// The model a role gets when it names an account of this backend and no model: null leaves it to the provider.
    Nullable!string modelWhenUnnamed(const Account a, Nullable!UsageReading usage) const
    {
        return Nullable!string.init;
    }

    // ── models ──

    /// Whether a bare model name is one of this vendor's, going by its name alone.
    abstract bool claims(string model) const;

    /// Whether a model could belong to an account of this backend. `catalogue` is the account's reported model IDs, when known.
    bool fits(string model, const string[] catalogue = null) const
    {
        return !model.length || claims(model);
    }

    /// Whether an account's own reported catalogue, not a model's name, decides what it offers.
    bool catalogueKeyed() const
    {
        return false;
    }

    /// Whether this account offers a model, given its last reading.
    bool offers(const Account a, string model, Nullable!UsageReading usage) const
    {
        return fits(model);
    }

    /// Whether a model may be an account's default, given its last reading.
    bool acceptsDefaultModel(const Account a, string model, Nullable!UsageReading usage) const
    {
        return fits(model);
    }

    /// Why an account that cannot run sessions has no default model.
    string noDefaultModel() const
    {
        return label ~ " accounts that cannot run agents have no default model.";
    }

    /// A reading's model catalogue as pickers should show it.
    Model[] catalogue(Model[] models) const
    {
        return models;
    }

    // ── one sign-in registered as several records, one per quota ──

    /// Whether a sign-in of this kind is registered as a primary record with companions.
    bool splitsQuota(AccountKind kind) const
    {
        return false;
    }

    /// Whether this record of a split sign-in is the one a model runs through.
    bool routes(const Account a, string model, Nullable!UsageReading usage) const
    {
        return true;
    }

    /// Whether a session moved onto this backend is given its earlier history in its first prompt, there being no session of the backend's own to translate it into.
    bool historyInPrompt() const
    {
        return false;
    }

    /// What tells one sign-in from another among records that split one. Records with the same key share a session's conversation.
    string sharedSignIn(const Account a) const
    {
        return null;
    }

    /// Refuse to register an account whose companions cannot be registered beside it.
    void checkRegistration(DB db, string name, AccountKind kind) const
    {
    }

    /// Called in the transaction that registers a new account, to add its companions.
    void registered(DB db, const Account a) const
    {
    }

    /// Called when an existing account's sign-in is about to change, so its companions follow.
    void repointed(DB db, const Account existing, AccountKind kind, string value) const
    {
    }

    /// Add the companions that sign-ins registered before companions existed are missing. Returns those that could not take their usual name.
    CompanionRename[] backfillCompanions(DB db) const
    {
        return null;
    }

    /// Why a companion cannot be configured itself. `primary` is the record it follows.
    string configureOnPrimary(string primary) const
    {
        return "Configure the sign-in on " ~ primary ~ ".";
    }

    /// Why a companion cannot be removed by itself.
    string removeWithPrimary(string primary) const
    {
        return "Remove " ~ primary ~ " to remove both accounts.";
    }

    // ── what is stored and shown ──

    /// An account as the rest of the server should see it: a backend may withhold a stored reading it knows to be wrong.
    Account sanitized(Account a) const
    {
        return a;
    }

    /// Validate a subscription plan setting for an account that signs in this way. An empty plan clears it.
    PlanSetting checkPlan(AccountKind kind, string plan, Nullable!double usdMonth) const
    {
        import headcount.company.types : fail;

        fail("Only Antigravity sign-ins have a Google plan.");
    }

    /// The plan an account names, or null.
    Nullable!Plan plan(const Account a) const
    {
        return Nullable!Plan.init;
    }

    /// Add what only this backend knows about an account to its view. `parent` is the name of the record it is a companion of, or null.
    void describe(const Account a, ref AccountView view, string parent) const
    {
    }

    // ── this machine's own sign-in ──

    /// The note on the account registered for this machine's own sign-in.
    string machineSignInNote() const
    {
        return "This machine's own " ~ label ~ " sign-in";
    }

    /// Names to try, in order, for the account of this machine's own sign-in.
    string[] machineAccountNames() const
    {
        return [id];
    }

    /// The n-th further name to try when those are all taken, or null to register nothing then.
    string spareMachineAccountName(int n) const
    {
        return null;
    }
}

/// A validated plan setting: the plan's ID and, for a custom plan, its monthly price. Both null clears it.
struct PlanSetting
{
    Nullable!string plan;
    Nullable!double usd_month;
}

/// The weekly limits that apply to one model, or why they cannot be told.
struct WeeklyLimits
{
    UsageWindow[] windows;
    string unclear; /// set when some weekly limit could not be tied to the model
}

/// A companion record registered under another name because its usual one was taken.
struct CompanionRename
{
    Account primary;
    string name, usual;
}

/// Every backend the server knows, in the order model names are matched against them.
const(AgentBackend)[] agentBackends()
{
    import headcount.agent.antigravity : Antigravity;
    import headcount.agent.claude : Claude;
    import headcount.agent.codex : Codex;

    static const(AgentBackend)[] all;
    if (all is null) all = [new Claude, new Antigravity, new Codex];
    return all;
}

/// The backend a provider name selects, or null.
const(AgentBackend) agentBackend(string provider)
{
    foreach (b; agentBackends)
        if (b.id == provider) return b;
    return null;
}

/// The backend of an account. Every stored account has one.
const(AgentBackend) backendOf(const Account a)
{
    auto b = agentBackend(a.provider);
    assert(b !is null, "account " ~ a.name ~ " names an unknown provider");
    return b;
}

/// Why an account cannot run sessions, or null when it can.
string noRuntimeReason(const Account a)
{
    return backendOf(a).noRuntimeReason(a.kind);
}

/// Whether some backend keeps this usage window per model.
bool perModelWindow(string windowKey)
{
    import std.algorithm : any;

    return agentBackends.any!(b => b.perModel(windowKey));
}

/// The provider a bare model name implies when no catalogue names it, or null.
string providerByName(string model)
{
    foreach (b; agentBackends)
        if (b.claims(model)) return b.id;
    return null;
}

unittest
{
    import std.algorithm : canFind;
    import std.exception : assertThrown;

    auto claude = agentBackend("claude"), codex = agentBackend("codex"), gemini = agentBackend("gemini");
    assert(agentBackend("mistral") is null);
    with (AccountKind)
    {
        assert(claude.runnable(machine) && codex.runnable(profile) && gemini.runnable(machine));
        assert(gemini.noRuntimeReason(apiKey).canFind("list models and usage only") && !gemini.runnable(profile));
        assertThrown(codex.checkKind(apiKey));
        claude.checkKind(apiKey);
        assert(gemini.defaultKind == apiKey && claude.defaultKind == machine);
    }
    assert(claude.fits("Opus-5") && !claude.fits("gpt-6") && codex.fits("gpt-6-sol") && !codex.fits("models/gemini-4") && codex.fits(""));
    assert(codex.fits("llama-9") && !codex.fits("sonnet-5")); // anything no other vendor claims is taken to be Codex's
    assert(gemini.fits("claude-x", ["claude-x"]) && !gemini.fits("claude-x") && gemini.fits("gemma-3"));
    assert(providerByName("fable-5") == "claude" && providerByName("learnlm-2") == "gemini" && providerByName("o4") == "codex" && providerByName("llama") is null);
    assert(claude.exampleKeyVariable == "ANTHROPIC_API_KEY_TEAM_B" && gemini.exampleKeyVariable == "GEMINI_API_KEY_TEAM_B");
    assert(claude.hostModelVariable == "HARNESS_MODEL" && gemini.hostModelVariable is null && claude.hostDefault && !gemini.hostDefault);
    assert(claude.machineSignInNote == "This machine's own Claude sign-in" && codex.machineSignInNote == "This machine's own Codex sign-in");
}

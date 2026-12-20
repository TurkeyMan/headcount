/// Codex as an agent backend.
module headcount.agent.codex;

import std.algorithm : any, map;
import std.regex : ctRegex, matchFirst;
import std.typecons : Nullable;

import headcount.agent : Account, AccountKind, AgentBackend, agentBackends, UsageReading, UsageWindow, WeeklyLimits;

final class Codex : AgentBackend
{
    override string id() const
    {
        return "codex";
    }

    override string label() const
    {
        return "Codex";
    }

    override string defaultProfileDir() const
    {
        import std.path : buildPath;
        import std.process : environment;
        import headcount.agent.profile : userHome;

        const named = environment.get("CODEX_HOME", "");
        return named.length ? named : buildPath(userHome, ".codex");
    }

    /// A Codex account is always a sign-in; a profile may itself be signed in with an API key.
    override void checkKind(AccountKind kind) const
    {
        import headcount.company.types : fail;

        if (kind == AccountKind.apiKey)
            fail(`Codex accounts are a sign-in: use kind "default" or "config_dir". To use an API key, sign that profile in with it using the Codex CLI.`);
    }

    override bool claims(string model) const
    {
        return !model.matchFirst(ctRegex!(`^(gpt|o\d|codex)`, "i")).empty;
    }

    /// Codex serves models under many names, so anything no other vendor claims is taken to be its own.
    override bool fits(string model, const string[] catalogue = null) const
    {
        return !model.length || !agentBackends.any!(b => b !is this && b.claims(model));
    }

    /// The one weekly limit of a Codex account counts every model.
    override WeeklyLimits weeklyLimits(const UsageReading u, string model) const
    {
        import std.algorithm : filter;
        import std.array : array;
        import std.regex : ctRegex, matchFirst;

        auto weekly = u.windows.filter!(w => w.weekly).map!(w => cast(UsageWindow) w).array;
        if (weekly.length == 1 && !weekly[0].key.get("").matchFirst(ctRegex!`^codex:codex:(primary|secondary):10080$`).empty) return WeeklyLimits(weekly);
        return weekly.length ? WeeklyLimits(null, "weekly model applicability is ambiguous") : WeeklyLimits.init;
    }

    override bool hostDefault() const
    {
        return true;
    }

    override string hostModelVariable() const
    {
        return "HARNESS_CODEX_MODEL";
    }

    override string signIn(const Account a) const
    {
        final switch (a.kind)
        {
        case AccountKind.machine: return "codex login";
        case AccountKind.profile: return "$env:CODEX_HOME='" ~ a.value ~ "'; codex login";
        case AccountKind.apiKey: return "set " ~ a.value ~ " where the host runs";
        }
    }
}

/// Turns of one model that carry the same share of their cost, summed.
struct TurnGroup
{
    Nullable!string model;
    long turns;
    double weight; /// the share of each turn that counts here
    Nullable!long tokens_in, tokens_out, cache_read, cache_write;
}

struct ApiRates
{
    double input, cached_input, output; /// USD per million tokens
}

struct ModelEstimate
{
    Nullable!string model;
    long turns;
    Nullable!double usd; /// null when the model has no known rate or its turns reported no tokens
    Nullable!ApiRates rates;
    Nullable!string source; /// where the rates are published
}

/**
 * What Codex turns would have cost at API rates. Codex on a subscription reports tokens, not dollars, so
 * this is a repricing for comparison: never a bill, and never what the subscription charged.
 */
struct ApiEstimate
{
    import vibe.data.serialization : embedNullable;

    Nullable!double usd; /// null when nothing could be priced
    bool partial = true;
    long turns, covered_turns, unsupported_turns, missing_token_turns;
    double omitted_write_tokens = 0;
    ModelEstimate[] models;
    string rate_version = API_RATE_VERSION;
    string assumptions = "Hypothetical repricing at 2026-12-12 Standard short-context API rates. Uncached input + cache reads + output only. Cache writes excluded: duration unknown; Codex zero writes may mean unreported. Request context size and processing tier unavailable; long-context/tier adjustments, regional premiums and tools excluded. Historical rates unverified. Not a bill, subscription charge, quota conversion or guaranteed lower bound.";
    string subscription_source = "https://learn.chatgpt.com/docs/pricing";
    @embedNullable Nullable!string scope_; /// what was priced, when the caller names it
}

enum API_RATE_VERSION = "2026-12-12-v1";

/// Standard rates for requests of up to 272K input tokens. Exact model IDs only: an alias is not guessed at.
private immutable ApiRates[string] API_RATES;

shared static this()
{
    API_RATES = [
        "gpt-6-astra": ApiRates(10, 1, 50),
        "gpt-6.1-sol": ApiRates(2, 0.1, 10),
        "gpt-6-sol": ApiRates(2, 0.2, 10),
        "gpt-6.1-terra": ApiRates(1, 0.05, 5),
        "gpt-6-luna": ApiRates(0.1, 0.01, 0.5),
    ];
}

ApiEstimate apiEstimate(const TurnGroup[] groups)
{
    ApiEstimate e;
    double amount = 0;
    size_t priced;
    foreach (g; groups)
    {
        ModelEstimate m = {model: g.model, turns: g.turns};
        e.turns += g.turns;
        if (auto rates = g.model.get("") in API_RATES)
        {
            double subtotal = 0;
            size_t known;
            foreach (i, count; [g.tokens_in, g.cache_read, g.tokens_out])
                if (!count.isNull && count.get >= 0)
                {
                    subtotal += count.get * [rates.input, rates.cached_input, rates.output][i] * g.weight / 1e6;
                    known++;
                }
            if (known) e.covered_turns += g.turns;
            if (known < 3) e.missing_token_turns += g.turns;
            if (known) m.usd = subtotal;
            priced += known;
            amount += subtotal;
            m.rates = *rates;
            m.source = "https://developers.openai.com/api/docs/models/" ~ g.model.get;
        }
        else e.unsupported_turns += g.turns;
        if (g.cache_write.get(0) > 0) e.omitted_write_tokens += g.cache_write.get * g.weight;
        e.models ~= m;
    }
    if (priced) e.usd = amount;
    return e;
}

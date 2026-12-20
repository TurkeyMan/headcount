/// Claude Code as an agent backend.
module headcount.agent.claude;

import std.regex : ctRegex, matchFirst;
import std.typecons : Nullable;

import headcount.agent : Account, AccountKind, AgentBackend, UsageReading, UsageWindow, WEEK_MS, WeeklyLimits;

final class Claude : AgentBackend
{
    override string id() const
    {
        return "claude";
    }

    override string label() const
    {
        return "Claude Code";
    }

    override string defaultProfileDir() const
    {
        import std.path : buildPath;
        import std.process : environment;
        import headcount.agent.profile : userHome;

        const named = environment.get("CLAUDE_CONFIG_DIR", "");
        return named.length ? named : buildPath(userHome, ".claude");
    }

    override bool claims(string model) const
    {
        return !model.matchFirst(ctRegex!(`^(claude|opus|sonnet|haiku|fable)`, "i")).empty;
    }

    override Nullable!string windowFamily(string windowKey) const
    {
        import std.algorithm : startsWith;
        import std.string : strip, toLower;

        if (windowKey == "claude:seven_day_opus") return Nullable!string("opus");
        if (windowKey == "claude:seven_day_sonnet") return Nullable!string("sonnet");
        if (!windowKey.startsWith("claude:model:")) return Nullable!string.init;
        const bucket = windowKey["claude:model:".length .. $].strip.toLower;
        return bucket.matchFirst(ctRegex!`^[a-z0-9]+$`).empty ? Nullable!string.init : Nullable!string(bucket);
    }

    override bool perModel(string windowKey) const
    {
        import std.algorithm : startsWith;

        return windowKey.startsWith("claude:model:") || !windowFamily(windowKey).isNull;
    }

    override bool undated(string windowKey) const
    {
        import std.algorithm : startsWith;

        return windowKey.startsWith("claude:model:") || windowKey == "claude:extra_usage";
    }

    /**
     * The account's weekly limit counts every model, and the Opus and Sonnet limits their own. A limit kept for
     * one family of models reports no length: it is read as weekly when it resets with the account's weekly limit.
     */
    override WeeklyLimits weeklyLimits(const UsageReading u, string model) const
    {
        import core.time : abs, seconds;
        import std.algorithm : canFind;
        import std.datetime.systime : SysTime;
        import std.string : toLower;

        import headcount.db : parseTime;

        enum AMBIGUOUS = "weekly model applicability is ambiguous";
        WeeklyLimits limits;
        Nullable!SysTime overall; // when the account's own weekly limit resets
        foreach (w; u.windows)
        {
            if (!w.weekly) continue;
            const key = w.key.get("");
            if (key == "claude:seven_day")
            {
                limits.windows ~= cast(UsageWindow) w;
                overall = parseTime(w.resets_at.get(""));
            }
            else if (key == "claude:seven_day_opus" && model.toLower.canFind("opus")) limits.windows ~= cast(UsageWindow) w;
            else if (key == "claude:seven_day_sonnet" && model.toLower.canFind("sonnet")) limits.windows ~= cast(UsageWindow) w;
            else if (!model.length || (key != "claude:seven_day_opus" && key != "claude:seven_day_sonnet")) limits.unclear = AMBIGUOUS;
        }
        foreach (w; u.windows)
        {
            const key = w.key.get("");
            if (windowFamily(key).isNull || w.weekly) continue;
            if (!model.length)
            {
                limits.unclear = AMBIGUOUS;
                continue;
            }
            if (!counts(key, model)) continue;
            const cycle = parseTime(w.resets_at.get(""));
            if (w.duration_ms.isNull && !cycle.isNull && !overall.isNull && abs(overall.get - cycle.get) <= 60.seconds)
            {
                UsageWindow weekly = cast(UsageWindow) w;
                weekly.duration_ms = WEEK_MS;
                limits.windows ~= weekly;
            }
            else limits.unclear = "model-scoped quota " ~ key ~ " has no identifiable weekly cycle";
        }
        return limits;
    }

    override string exampleKeyVariable() const
    {
        return "ANTHROPIC_API_KEY_TEAM_B";
    }

    override bool hostDefault() const
    {
        return true;
    }

    override string hostModelVariable() const
    {
        return "HARNESS_MODEL";
    }

    override string signIn(const Account a) const
    {
        final switch (a.kind)
        {
        case AccountKind.machine: return "claude";
        case AccountKind.profile: return "$env:CLAUDE_CONFIG_DIR='" ~ a.value ~ "'; claude";
        case AccountKind.apiKey: return "set " ~ a.value ~ " where the host runs";
        }
    }

    override string machineSignInNote() const
    {
        return "This machine's own Claude sign-in";
    }
}

/**
 * The checks a forge reports on a commit, and what they come to.
 *
 * A repository either names the checks it requires or names none. Named, each must have passed by its latest
 * attempt. With none named, the forge's own inventory of the commit decides: every check it lists must have
 * passed or been skipped, and the inventory must be seen whole.
 */
module headcount.forge.checks;

import std.algorithm : any, canFind, filter, map, sort;
import std.array : array;

/// How one check on a commit stands.
enum CheckState : string
{
    queued = "queued",
    running = "running",
    success = "success",
    neutral = "neutral", /// finished with nothing to say: neutral, or skipped
    failure = "failure",
    other = "other", /// finished in a way that never passes, such as stale
}

struct Check
{
    string name, publisher; /// what it is called, and the application that reported it
    long attempt;
    string url;
    CheckState state;
    long suite; /// the suite it runs in, where same-named checks of other suites are other checks; zero when not said
}

/// A group of checks one application runs on a commit.
struct CheckSuite
{
    long id;
    string app;
    bool completed;
    long runs; /// how many checks the forge counts in it
}

/// What was read of a commit's checks.
struct Checks
{
    Check[] checks;
    CheckSuite[] suites;
    bool suitesRead; /// false when they were not asked for, or changed while the checks were read
}

/// A check a repository requires, and who must have published it.
struct RequiredCheck
{
    string name, publisher;
}

/// What the checks on a commit come to. `incomplete` is a reading that cannot decide, even if a check in it failed.
enum Outcome
{
    pass,
    fail,
    pending,
    incomplete,
}

struct Verdict
{
    Outcome outcome;
    Check[] checks; /// the latest attempt of each check counted
    string[] waiting; /// what keeps the commit from passing, for people
}

/**
 * Judge a commit by its checks. With checks required, each one's latest attempt must have succeeded. With
 * none required, there must be at least one check, every suite that has checks must have completed and must
 * hold exactly the checks seen in it, and each check's latest attempt must have succeeded or been neutral. A
 * workflow adds checks as its earlier jobs finish, hence the completed suites; a suite without checks is
 * ignored, since every installed application gets one. A reading that is missing, ambiguous or at odds with
 * itself never passes.
 */
Verdict verdict(const RequiredCheck[] required, const Checks seen)
{
    Verdict v;
    bool incomplete;
    // The latest attempt among those of one check; none when it is not numbered, or two share the number.
    static bool latestOf(const Check[] matching, out Check latest)
    {
        auto sorted = matching.dup;
        sorted.sort!((a, b) => a.attempt > b.attempt);
        if (!sorted.length || sorted[0].attempt <= 0 || (sorted.length > 1 && sorted[1].attempt == sorted[0].attempt)) return false;
        latest = sorted[0];
        return true;
    }

    if (required.length)
    {
        foreach (rule; required)
        {
            auto matching = seen.checks.filter!(c => c.name == rule.name && c.publisher == rule.publisher).array;
            Check latest;
            if (!latestOf(matching, latest))
            {
                incomplete = true;
                v.waiting ~= rule.name ~ (matching.length ? " (unreadable)" : " (not run)");
                continue;
            }
            // A required check is its name and publisher in any suite, so that a retry is the same check.
            latest.suite = 0;
            v.checks ~= latest;
            if (latest.state != CheckState.success) v.waiting ~= rule.name ~ " (" ~ cast(string) latest.state ~ ")";
        }
    }
    else
    {
        Check[][] groups;
        foreach (c; seen.checks)
        {
            bool placed;
            foreach (ref g; groups)
                if (g[0].suite == c.suite && g[0].name == c.name && g[0].publisher == c.publisher)
                {
                    g ~= c;
                    placed = true;
                    break;
                }
            if (!placed) groups ~= [cast() c];
        }
        foreach (matching; groups)
        {
            Check latest;
            if (!latestOf(matching, latest))
            {
                incomplete = true;
                v.waiting ~= matching[0].name ~ " (unreadable)";
                continue;
            }
            v.checks ~= latest;
            if (latest.state != CheckState.success && latest.state != CheckState.neutral) v.waiting ~= latest.name ~ " (" ~ cast(string) latest.state ~ ")";
        }
        if (!seen.suitesRead)
        {
            incomplete = true;
            v.waiting ~= "check suites (unread or changing)";
        }
        else
        {
            // Checks and suites are read apart. Unless they describe one inventory, a job may be missing from the checks.
            auto listed = seen.suites.filter!(s => s.runs > 0).array;
            if (v.checks.any!(c => !c.suite || !listed.any!(s => s.id == c.suite)) || listed.any!(s => v.checks.filter!(c => c.suite == s.id).array.length != s.runs))
            {
                incomplete = true;
                v.waiting ~= "check runs and suites (inconsistent)";
            }
            foreach (s; listed)
                if (!s.completed) v.waiting ~= s.app ~ " check suite (running)";
        }
        if (!groups.length) v.waiting ~= "any check run (none reported)";
    }
    v.outcome = incomplete ? Outcome.incomplete : v.checks.any!(c => c.state == CheckState.failure) ? Outcome.fail : v.waiting.length ? Outcome.pending : Outcome.pass;
    return v;
}

unittest
{
    static Check run(string name, long attempt, CheckState state, long suite = 7) => Check(name, "github-actions", attempt, "https://github.com/acme/app/runs/1", state, suite);
    const build = RequiredCheck("build", "github-actions");

    // Required checks: the latest attempt of each decides, in whatever suite it ran.
    auto named = verdict([build], Checks([run("build", 1, CheckState.failure), run("build", 2, CheckState.success, 8), run("lint", 3, CheckState.failure)]));
    assert(named.outcome == Outcome.pass && named.checks.length == 1 && named.checks[0].attempt == 2 && !named.checks[0].suite && !named.waiting.length);
    assert(verdict([build], Checks([run("lint", 3, CheckState.success)])) == Verdict(Outcome.incomplete, null, ["build (not run)"]));
    assert(verdict([build], Checks([run("build", 2, CheckState.success), run("build", 2, CheckState.failure)])).waiting == ["build (unreadable)"]);
    assert(verdict([build], Checks([run("build", 2, CheckState.running)])).outcome == Outcome.pending);
    assert(verdict([build], Checks([run("build", 2, CheckState.neutral)])).waiting == ["build (neutral)"]);
    assert(verdict([build], Checks([run("build", 2, CheckState.failure)])).outcome == Outcome.fail);

    // None required: every check the forge lists, in suites seen whole and completed.
    const whole = [CheckSuite(7, "github-actions", true, 2), CheckSuite(9, "dependabot", false, 0)];
    auto all = verdict(null, Checks([run("build", 1, CheckState.success), run("docs", 2, CheckState.neutral)], whole.dup, true));
    assert(all.outcome == Outcome.pass && all.checks.length == 2 && all.checks[0].suite == 7);
    assert(verdict(null, Checks([run("build", 1, CheckState.success), run("docs", 2, CheckState.failure)], whole.dup, true)).outcome == Outcome.fail);
    assert(verdict(null, Checks([run("build", 1, CheckState.success), run("docs", 2, CheckState.other)], whole.dup, true)) .waiting == ["docs (other)"]);
    assert(verdict(null, Checks([run("build", 1, CheckState.success)], whole.dup, true)).waiting == ["check runs and suites (inconsistent)"]);
    assert(verdict(null, Checks([run("build", 1, CheckState.success), run("docs", 2, CheckState.success, 8)], whole.dup, true)).outcome == Outcome.incomplete);
    assert(verdict(null, Checks([run("build", 1, CheckState.success), run("docs", 2, CheckState.failure)], null, false))
        == Verdict(Outcome.incomplete, [run("build", 1, CheckState.success), run("docs", 2, CheckState.failure)], ["docs (failure)", "check suites (unread or changing)"]));
    assert(verdict(null, Checks([run("build", 1, CheckState.success)], [CheckSuite(7, "github-actions", false, 1)], true))
        == Verdict(Outcome.pending, [run("build", 1, CheckState.success)], ["github-actions check suite (running)"]));
    assert(verdict(null, Checks(null, [CheckSuite(9, "dependabot", true, 0)], true)) == Verdict(Outcome.pending, null, ["any check run (none reported)"]));
    // The same name in two suites is two checks.
    assert(verdict(null, Checks([run("build", 1, CheckState.success), run("build", 2, CheckState.success, 8)],
        [CheckSuite(7, "github-actions", true, 1), CheckSuite(8, "github-actions", true, 1)], true)).checks.length == 2);
}

/**
 * What the server's thread spends its time on.
 *
 * Requests, the host's duties and what turns ask for all share one thread. A call that keeps it long is said where
 * it happens; many short ones are not, and together they can fill the thread just as well. So each piece of work
 * reports its time here, and once a minute the ones that used the most in total are printed.
 */
module headcount.busy;

import core.time : Duration, minutes, MonoTime;

/// How many kinds of work a summary names.
enum NAMED = 5;

private struct Spent
{
    Duration time;
    size_t times;
}

private Spent[string] tally;
private MonoTime since;

/// Record that `what` kept the thread for `time`. Returns the summary line when a minute has passed, else null.
string spent(string what, Duration time, MonoTime now = MonoTime.currTime)
{
    if (since == MonoTime.init) since = now;
    if (auto s = what in tally)
    {
        s.time += time;
        s.times++;
    }
    else tally[what] = Spent(time, 1);
    if (now - since < 1.minutes) return null;
    const line = summary(now - since);
    tally = null;
    since = now;
    return line;
}

/// The same, printed.
void note(string what, Duration time)
{
    import std.stdio : stdout;

    const line = spent(what, time);
    if (line is null) return;
    try
    {
        stdout.writeln(line);
        stdout.flush();
    }
    catch (Exception) {}
}

/// A request's path with its numbers taken out, so that one route is one kind of work.
string kind(string method, string path)
{
    import std.ascii : isDigit;

    auto name = method ~ " ";
    bool number;
    foreach (c; path)
    {
        if (c.isDigit)
        {
            if (!number) name ~= 'n';
            number = true;
        }
        else
        {
            name ~= c;
            number = false;
        }
    }
    return name;
}

private string summary(Duration over)
{
    import std.algorithm : sort;
    import std.array : array;
    import std.format : format;

    Duration all;
    foreach (s; tally) all += s.time;
    auto names = tally.keys.array;
    names.sort!((a, b) => tally[a].time > tally[b].time || (tally[a].time == tally[b].time && a < b));
    const span = over.total!"msecs";
    auto line = format("[busy] %s%% of %s s:", span ? all.total!"msecs" * 100 / span : 0, span / 1000);
    foreach (i, name; names)
    {
        if (i == NAMED) break;
        line ~= format("%s %s %s ms in %s", i ? ";" : "", name, tally[name].time.total!"msecs", tally[name].times);
    }
    return line;
}

unittest
{
    import core.time : msecs, seconds;

    tally = null;
    since = MonoTime.init;
    const start = MonoTime.currTime;
    assert(spent("a", 300.msecs, start) is null);
    assert(spent("b", 900.msecs, start + 1.seconds) is null);
    assert(spent("a", 300.msecs, start + 2.seconds) is null);
    foreach (i; 0 .. 6) assert(spent("c" ~ cast(char)('0' + i), (i + 1).msecs, start + 3.seconds) is null);
    assert(spent("a", 0.msecs, start + 60.seconds) == "[busy] 2% of 60 s: b 900 ms in 1; a 600 ms in 3; c5 6 ms in 1; c4 5 ms in 1; c3 4 ms in 1");
    assert(spent("a", 1.msecs, start + 61.seconds) is null);
    assert(kind("GET", "/api/session/S-504/record") == "GET /api/session/S-n/record");
}

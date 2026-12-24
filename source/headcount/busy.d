/**
 * What the server's thread spends its time on.
 *
 * Requests, the host's duties and what turns ask for all share one thread. A call that keeps it long is said where
 * it happens; many short ones are not, and together they can fill the thread just as well. So each piece of work
 * reports its time here, and once a minute the ones that used the most in total are printed. So are those that asked
 * the garbage collector for the most memory: what is noisy there is better allocated and freed by hand.
 */
module headcount.busy;

import core.time : Duration, minutes, MonoTime;

/// How many kinds of work a summary names for their time, and for their memory.
enum NAMED = 5, NOISY = 3;

private struct Spent
{
    Duration time;
    size_t times;
    ulong allocated;
}

/// A piece of work in progress: when it began, and what its thread had allocated by then.
struct Work
{
    private MonoTime began;
    private ulong before;

    static Work begin() => Work(MonoTime.currTime, allocated());

    Duration time() const => MonoTime.currTime - began;
}

private ulong allocated()
{
    import core.memory : GC;

    return GC.allocatedInCurrentThread;
}

private shared ulong beside; // allocated by work on other threads since the last summary

/// Add the memory that work beside the server's thread asked for.
void noteBeside(const Work work)
{
    import core.atomic : atomicOp;

    beside.atomicOp!"+="(allocated() - work.before);
}

private Spent[string] tally;
private MonoTime since;

/// Record that `what` kept the thread for `time` and allocated so many `bytes`. Returns the summary line when a minute has passed, else null.
string spent(string what, Duration time, ulong bytes = 0, MonoTime now = MonoTime.currTime)
{
    if (since == MonoTime.init) since = now;
    if (auto s = what in tally)
    {
        s.time += time;
        s.times++;
        s.allocated += bytes;
    }
    else tally[what] = Spent(time, 1, bytes);
    if (now - since < 1.minutes) return null;
    giveBack();
    const line = summary(now - since) ~ noise() ~ memory();
    tally = null;
    since = now;
    return line;
}

/// The same of work that is done, printed. What it waited for `away` from the thread is not counted. Returns how long it kept the thread.
Duration note(string what, const Work work, Duration away = Duration.zero)
{
    import std.stdio : stdout;

    const time = work.time - away, line = spent(what, time, allocated() - work.before);
    if (line is null) return time;
    try
    {
        stdout.writeln(line);
        stdout.flush();
    }
    catch (Exception) {}
    return time;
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

/// The garbage collector's heap, and what collecting it has cost since the server started.
struct Heap
{
    size_t used, free; /// bytes
    size_t collections;
    Duration collecting, longest; /// how long the program stood still for them
}

/// ditto
Heap heap()
{
    import core.memory : GC;

    const now = GC.stats, all = GC.profileStats;
    return Heap(now.usedSize, now.freeSize, all.numCollections, all.totalPauseTime, all.maxPauseTime);
}

// What the last collections emptied is the system's again: the collector would keep it, and a server that once read
// something long would stay that large until it ends.
private void giveBack()
{
    import core.memory : GC;

    GC.minimize();
}

private string memory()
{
    import std.format : format;

    const h = heap();
    return format("; heap %s MB used, %s MB free, %s collections so far stopping %s ms, %s ms at most", h.used >> 20, h.free >> 20, h.collections,
        h.collecting.total!"msecs", h.longest.total!"msecs");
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

// Which work asked for the most memory.
private string noise()
{
    import core.atomic : atomicExchange;
    import std.algorithm : filter, sort;
    import std.array : array;
    import std.format : format;

    ulong all;
    foreach (s; tally) all += s.allocated;
    auto line = format("; allocated %s MB", all >> 20);
    auto names = tally.byKey.filter!(n => tally[n].allocated >> 20).array;
    names.sort!((a, b) => tally[a].allocated > tally[b].allocated || (tally[a].allocated == tally[b].allocated && a < b));
    foreach (i, name; names)
    {
        if (i == NOISY) break;
        line ~= format("%s %s %s", i ? "," : ":", name, tally[name].allocated >> 20);
    }
    return line ~ format(", and %s MB beside it", atomicExchange(&beside, 0UL) >> 20);
}

unittest
{
    import core.time : msecs, seconds;
    import std.algorithm : canFind, startsWith;

    tally = null;
    since = MonoTime.init;
    const start = MonoTime.currTime;
    assert(spent("a", 300.msecs, 1 << 20, start) is null);
    assert(spent("b", 900.msecs, 1000, start + 1.seconds) is null);
    assert(spent("a", 300.msecs, 2 << 20, start + 2.seconds) is null);
    foreach (i; 0 .. 6) assert(spent("c" ~ cast(char)('0' + i), (i + 1).msecs, i << 20, start + 3.seconds) is null);
    const line = spent("a", 0.msecs, 0, start + 60.seconds);
    assert(line.startsWith("[busy] 2% of 60 s: b 900 ms in 1; a 600 ms in 3; c5 6 ms in 1; c4 5 ms in 1; c3 4 ms in 1; allocated 18 MB: c5 5, c4 4, a 3, and "), line);
    assert(line.canFind(" MB beside it; heap "), line);
    assert(spent("a", 1.msecs, 0, start + 61.seconds) is null);
    // Work counts what its own thread allocates.
    const work = Work.begin;
    auto some = new ubyte[](1 << 16);
    assert(allocated() - work.before >= some.length);
    assert(kind("GET", "/api/session/S-504/record") == "GET /api/session/S-n/record");
}

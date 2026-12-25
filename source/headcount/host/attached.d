/**
 * A server that belongs to the program that started it.
 *
 * The parent keeps the other end of the server's standard input. A line saying `stop`, or that input ending,
 * asks the server to stand down: so a parent that crashes takes its server with it, and no signal is needed,
 * which Windows has none of between unrelated processes.
 */
module headcount.host.attached;

import core.thread : Thread;

import vibe.core.core : runTask;
import vibe.core.log : LogLevel, setLogLevel;
import vibe.core.sync : createSharedManualEvent, ManualEvent;

/// What the server exits with when it is to be started again by its parent.
enum START_AGAIN = 42;

/// The commands in what a parent writes, a piece at a time.
struct Commands
{
    private char[] line;

    /// Take in some more of it. Returns whether the parent asked for the server to stop.
    bool stops(const(char)[] some)
    {
        import std.string : strip;

        bool asked;
        foreach (c; some)
        {
            if (c != '\n')
            {
                // Nothing a parent says is long; what is not a command is dropped.
                if (line.length < 64) line ~= c;
                continue;
            }
            if (line.strip == "stop") asked = true;
            line.length = 0;
        }
        return asked;
    }
}

private final class Leash
{
    shared(ManualEvent) dropped;

    this()
    {
        dropped = createSharedManualEvent();
    }
}

// Read what is on standard input now, waiting for some. Not through the C library: its lock on the stream would be held
// for as long as the read waits, and the program could not end meanwhile. Empty when the input has ended.
private char[] some(char[] room)
{
    version (Windows)
    {
        import core.sys.windows.winbase : GetStdHandle, ReadFile, STD_INPUT_HANDLE;
        import core.sys.windows.windef : DWORD;

        DWORD got;
        return ReadFile(GetStdHandle(STD_INPUT_HANDLE), room.ptr, cast(DWORD) room.length, &got, null) ? room[0 .. got] : null;
    }
    else
    {
        import core.stdc.errno : EINTR, errno;
        import core.sys.posix.unistd : read;

        for (;;)
        {
            const got = read(0, room.ptr, room.length);
            if (got >= 0) return room[0 .. got];
            if (errno != EINTR) return null;
        }
    }
}

/// Call `then` on this thread's event loop, once, when the parent asks the server to stop or is gone.
void whenLetGo(void delegate() nothrow then)
{
    auto leash = new Leash;
    runTask(() nothrow {
        try leash.dropped.wait(0);
        catch (Exception) {}
        then();
    });
    auto listener = new Thread({
        Commands commands;
        char[256] room;
        for (;;)
        {
            const got = some(room[]);
            // With the parent gone nobody reads what is written. vibe takes a line it cannot write for a fault in the program.
            if (!got.length) setLogLevel(LogLevel.none);
            if (!got.length || commands.stops(got)) break;
        }
        leash.dropped.emit();
    });
    listener.isDaemon = true;
    listener.start();
}

unittest
{
    Commands commands;
    assert(!commands.stops("st") && commands.stops("op\r\n") && !commands.stops("stopping\nnot stop\n\n") && commands.stops("what\nstop\n"));
    foreach (i; 0 .. 100) assert(!commands.stops("stop"));
    assert(!commands.stops("\n") && commands.stops("stop\n"));
}

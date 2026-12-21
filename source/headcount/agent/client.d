/**
 * A vendor's client as a child process, and what a turn hears while it runs one.
 *
 * Every backend here runs its turn the same way: a client is started, spoken to in lines on its standard
 * streams, and meanwhile the host may hand the turn a message or tell it to stop. All of that reaches the
 * turn's own thread through one inbox, in the order it happened, so that a turn's conversation with its
 * client is only ever touched by that thread and the host is never kept waiting on it.
 */
module headcount.agent.client;

import core.sync.condition : Condition;
import core.sync.mutex : Mutex;
import core.thread : Thread;
import core.time : Duration, MonoTime, seconds;

/// Something a turn hears.
struct Heard
{
    enum Kind
    {
        line, /// the client wrote a line
        gone, /// the client's output ended
        steer, /// the host hands the turn a message
        abort, /// the host tells the turn to stop
        nothing, /// the wait ran out
    }

    Kind kind;
    string text, asPrompt;
    bool urgent;
    long[] chats;
    long receipt; /// of a message handed over: what the host is told once the client has taken it in
}

/// What a turn hears, in the order it happened. Anyone may put; only the turn's thread takes.
final class Inbox
{
    private Mutex lock;
    private Condition arrived;
    private Heard[] waiting;
    private bool closed;

    this()
    {
        lock = new Mutex;
        arrived = new Condition(lock);
    }

    /// Leave something for the turn. False when the turn is over and will never take it.
    bool put(Heard heard)
    {
        synchronized (lock)
        {
            if (closed) return false;
            waiting ~= heard;
            arrived.notify();
            return true;
        }
    }

    /// The next thing heard, waiting for it no longer than `atMost`.
    Heard take(Duration atMost = Duration.max)
    {
        const until = atMost == Duration.max ? MonoTime.max : MonoTime.currTime + atMost;
        synchronized (lock)
        {
            while (!waiting.length)
            {
                if (atMost == Duration.max) arrived.wait();
                else
                {
                    const left = until - MonoTime.currTime;
                    if (left <= Duration.zero || !arrived.wait(left))
                    {
                        if (waiting.length) break;
                        return Heard(Heard.Kind.nothing);
                    }
                }
            }
            auto first = waiting[0];
            waiting = waiting[1 .. $];
            return first;
        }
    }

    /// The turn is over: nothing more is taken. Returns what was left and never heard.
    Heard[] close()
    {
        synchronized (lock)
        {
            closed = true;
            auto left = waiting;
            waiting = null;
            return left;
        }
    }
}

/// Whether this program has a console, shown or hidden.
bool hasConsole()
{
    version (Windows)
    {
        import core.sys.windows.wincon : GetConsoleWindow;

        return GetConsoleWindow() !is null;
    }
    else return true;
}

/**
 * Give this program a console that is not shown, when it has none. A client started to share it, and
 * whatever console programs that client starts, then run in it without a window opening for each.
 */
void keepHiddenConsole()
{
    version (Windows)
    {
        import core.sys.windows.wincon : AllocConsole, GetConsoleWindow;
        import core.sys.windows.winuser : ShowWindow, SW_HIDE;

        if (GetConsoleWindow() !is null || !AllocConsole()) return;
        if (auto window = GetConsoleWindow()) ShowWindow(window, SW_HIDE);
    }
}

/// How long, in milliseconds, a client's streams are read on after it has ended.
private enum LINGER = 2000;

/// A client process whose lines go to an inbox.
final class Child
{
    import headcount.process : Console, Piped, Proc, Start;

    private Proc pipes;
    private Thread reader, listener;
    private bool inputOpen;
    private string said; // the end of what it wrote on its error stream

    /**
     * Start a client. `env` is its whole environment when it has any entries, else it has this process's.
     * With `sharesConsole` it is given this program's console and no window of its own, so that the console
     * programs it starts in turn share that one too and open none. Throws when it cannot be started.
     */
    this(string[] command, string[string] env, string cwd, Inbox inbox, bool sharesConsole = false)
    {
        // A client that has gone must fail our write, not end this process.
        version (Posix)
        {
            import core.sys.posix.signal : SIG_IGN, SIGPIPE, signal;

            signal(SIGPIPE, SIG_IGN);
        }
        // It is given its three streams and nothing else this process has open.
        pipes = Proc.start(command, Piped.all, Start(env: env, wholeEnv: env.length > 0, cwd: cwd,
            console: sharesConsole && hasConsole() ? Console.shared_ : Console.hidden));
        inputOpen = true;
        reader = new Thread({
            try
                foreach (line; pipes.stdout.byLineCopy) inbox.put(Heard(Heard.Kind.line, line));
            catch (Exception) {}
            inbox.put(Heard(Heard.Kind.gone));
        });
        // What it says on its error stream is kept for when it dies with nothing else to say.
        listener = new Thread({
            try
                foreach (line; pipes.stderr.byLineCopy)
                {
                    said ~= line ~ "\n";
                    if (said.length > 4000) said = said[$ - 2000 .. $];
                }
            catch (Exception) {}
        });
        // One left reading a stream that never ends does not keep this process from ending.
        reader.isDaemon = true;
        listener.isDaemon = true;
        reader.start();
        listener.start();
    }

    /// Whether its input is still open.
    bool listening() const => inputOpen;

    /// Write it a line. Nothing happens once its input is closed, or when it has gone.
    void write(string line)
    {
        if (!inputOpen) return;
        try
        {
            pipes.stdin.writeln(line);
            pipes.stdin.flush();
        }
        catch (Exception) {}
    }

    /// Close its input, which tells it nothing more is coming.
    void closeInput()
    {
        if (!inputOpen) return;
        inputOpen = false;
        try pipes.stdin.close();
        catch (Exception) {}
    }

    /// Kill it. Its own children are left to it.
    void kill()
    {
        pipes.kill();
    }

    /**
     * Wait for it to end and return its exit status. Its output is read to the end, unless a process of its
     * own has kept the streams and outlives it: those are given a moment and then left.
     */
    int finish()
    {
        import core.time : msecs;
        closeInput();
        const status = pipes.wait();
        foreach (stream; [reader, listener])
            for (auto waited = 0; stream.isRunning && waited < LINGER; waited += 10) Thread.sleep(10.msecs);
        return status;
    }

    /// The end of what it wrote on its error stream, without terminal colours.
    string complaint() const
    {
        import std.regex : ctRegex, replaceAll;
        import std.string : strip;

        return said.replaceAll(ctRegex!`\x1b\[[0-9;]*m`, "").strip;
    }
}

unittest
{
    import core.time : msecs;

    auto inbox = new Inbox;
    assert(inbox.take(1.msecs).kind == Heard.Kind.nothing);
    assert(inbox.put(Heard(Heard.Kind.line, "a")) && inbox.put(Heard(Heard.Kind.abort)));
    assert(inbox.take().text == "a" && inbox.take(1.seconds).kind == Heard.Kind.abort);
    inbox.put(Heard(Heard.Kind.steer, "late"));
    auto left = inbox.close();
    assert(left.length == 1 && left[0].text == "late" && !inbox.put(Heard(Heard.Kind.gone)));

    // A client's lines arrive in order, and then that it has gone.
    version (Windows) string[] command = ["cmd", "/c", "echo one& echo two& exit /b 3"];
    else string[] command = ["sh", "-c", "echo one; echo two; exit 3"];
    auto heard = new Inbox;
    auto child = new Child(command, null, ".", heard);
    import std.string : strip;

    assert(heard.take(20.seconds).text.strip == "one" && heard.take(20.seconds).text.strip == "two" && heard.take(20.seconds).kind == Heard.Kind.gone);
    assert(child.finish() == 3);
}

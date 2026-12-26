/**
 * `headcount service`: what an installation runs so that its server keeps running and can be updated.
 *
 * The folder the program lies in is the installation: its settings file, its log, and the versions of the
 * server (`headcount.service.slots`). The program there is only the service; the server runs from a version. It stays
 * the one that was installed while versions come and go. So what passes between the two must not change: the arguments
 * a server is started with, `backup` and `restore`, what it says on its output, and the codes it exits with.
 */
module headcount.service;

import std.conv : to;
import std.file : exists;
import std.path : buildPath;
import std.stdio : File;

import headcount.service.slots : PROGRAM, Slots;
import headcount.service.supervisor : ROOT_VARIABLE, Running, Supervisor;

/// Where the service writes when it is not given a place: standard output under systemd, which keeps it, and otherwise a file in the installation.
private string logPlace(string root)
{
    import std.process : environment;

    return environment.get("JOURNAL_STREAM", null).length ? "-" : buildPath(root, "headcount.log");
}

/// A log that is begun anew when it has grown long; the one before is kept.
private final class Log
{
    private immutable string path;
    private immutable ulong longest;
    private File file;
    private ulong length;

    this(string path, ulong longest = 20 * 1024 * 1024)
    {
        this.path = path;
        this.longest = longest;
        if (path != "-") open();
    }

    private void open()
    {
        file = File(path, "ab");
        length = file.size;
    }

    /// Write a line, from any thread. A disk that is full must not stop the server.
    void write(const(char)[] line)
    {
        import std.datetime.systime : Clock;
        import std.file : rename;
        import std.format : format;
        import std.stdio : stdout;

        synchronized (this)
        {
            try
            {
                if (path == "-")
                {
                    stdout.writeln(line);
                    stdout.flush();
                    return;
                }
                const now = Clock.currTime;
                const text = format!"%04d-%02d-%02d %02d:%02d:%02d %s\n"(now.year, cast(int) now.month, now.day, now.hour, now.minute, now.second, line);
                if (length + text.length > longest)
                {
                    file.close();
                    rename(path, path ~ ".previous");
                    open();
                }
                file.rawWrite(text);
                file.flush();
                length += text.length;
            }
            catch (Exception) {}
        }
    }
}

// The one service of this process, for what the system tells it.
private __gshared Supervisor serving;

version (Windows)
{
    import core.sys.windows.windows : BOOL, DWORD;

    private extern (Windows) BOOL onConsole(DWORD what) nothrow
    {
        import core.sys.windows.windows : CTRL_BREAK_EVENT, CTRL_C_EVENT, Sleep;

        serving.stop();
        // When the console is closed or the user signs off, the process ends as soon as this returns: the server is given its time.
        if (what != CTRL_C_EVENT && what != CTRL_BREAK_EVENT) Sleep(120_000);
        return 1;
    }
}
else private extern (C) void stopServing(int) nothrow @nogc
{
    serving.stop();
}

private void heedTheSystem()
{
    version (Windows)
    {
        import core.sys.windows.windows : SetConsoleCtrlHandler;

        SetConsoleCtrlHandler(&onConsole, 1);
    }
    else
    {
        import core.sys.posix.signal : SIG_IGN, SIGINT, signal, SIGPIPE, SIGTERM;

        signal(SIGTERM, &stopServing);
        signal(SIGINT, &stopServing);
        // A server that has just ended must not take its service with it when it is spoken to.
        signal(SIGPIPE, SIG_IGN);
    }
}

// The program in a folder and the libraries it loads.
private string[] partsIn(string folder)
{
    import std.algorithm : endsWith;
    import std.file : dirEntries, SpanMode;
    import std.path : baseName;

    string[] parts = [PROGRAM];
    foreach (entry; dirEntries(folder, SpanMode.shallow))
        if (entry.name.endsWith(".dll")) parts ~= entry.name.baseName;
    return parts;
}

/**
 * Run the service of the installation this program lies in, until it is told to stop. `arguments` go to the
 * server. `log` is a file, "-" for standard output, or null for the usual place.
 */
int runService(string[] arguments, string log)
{
    import std.algorithm : canFind;
    import std.file : thisExePath;
    import std.path : dirName;
    import std.process : pipe;
    import headcount.about : VERSION;
    import headcount.company.types : HeadcountError;
    import headcount.process : Proc, Start;

    const root = thisExePath().dirName;
    auto only = File(buildPath(root, "service.lock"), "wb");
    if (!only.tryLock()) throw new HeadcountError("The service of " ~ root ~ " is running already.");
    auto slots = new Slots(root);
    slots.install(partsIn(root), VERSION);
    const settings = buildPath(root, "headcount.conf");
    const own = !arguments.canFind("--config") && settings.exists ? ["--config", settings] : null;

    auto written = new Log(log.length ? log : logPlace(root));
    serving = new Supervisor(slots, &written.write);
    serving.start = (int slot) {
        auto input = pipe(), output = pipe();
        Start with_ = {env: [ROOT_VARIABLE: root]};
        auto process = Proc.start([slots.program(slot), "serve", "--attached"] ~ own ~ arguments, input.readEnd, output.writeEnd, output.writeEnd, with_);
        return Running(process, input.writeEnd, output.readEnd);
    };
    // The databases are the server's: it finds them by the settings it runs with.
    string ask(int slot, string[] what)
    {
        import std.string : strip;
        import headcount.process : run;

        const ran = run([slots.program(slot)] ~ what ~ own ~ arguments);
        if (ran.status) throw new Exception(ran.output.strip);
        return ran.output;
    }

    serving.copyDatabases = (int slot, string version_) {
        import std.algorithm : startsWith;
        import std.string : lineSplitter, stripRight;
        import headcount.service.update : COPIED;

        const said = ask(slot, ["backup", "--before", version_]);
        foreach (line; said.lineSplitter)
            if (line.startsWith(COPIED)) return line[COPIED.length .. $].stripRight.idup;
        throw new Exception(said);
    };
    serving.putBack = (int slot, string copies) { ask(slot, ["restore", copies]); };
    heedTheSystem();
    return serving.run();
}

/// Put an archive in place in the installation this program lies in, or the version before the one in use when `archive` is null. Returns the version.
string updateHere(string archive, string sha256)
{
    import std.file : thisExePath;
    import std.path : dirName;
    import headcount.about : VERSION;
    import headcount.company.types : fail;
    import headcount.service.update : Updates;

    const root = thisExePath().dirName;
    if (archive is null) return new Slots(root).goBack();
    if (!archive.exists) fail("There is no file " ~ archive ~ ".");
    return new Updates(root, VERSION, null).put(archive, sha256);
}

unittest
{
    import std.algorithm : count, endsWith;
    import std.array : replicate;
    import std.file : getSize, readText;
    import headcount.service.slots : clear, testFolder;

    const root = testFolder("installation");
    scope (exit) clear(root);
    // The log begins anew when it is long, and the one before is kept.
    const path = buildPath(root, "headcount.log");
    auto log = new Log(path, 200);
    foreach (i; 0 .. 20) log.write("line " ~ i.to!string);
    log.file.close();
    assert(readText(path).endsWith(" line 19\n") && readText(path ~ ".previous").endsWith("\n") && getSize(path) <= 200);
    assert(readText(path).count('\n') + readText(path ~ ".previous").count('\n') < 20);

}

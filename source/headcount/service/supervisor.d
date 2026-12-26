/**
 * The service: this program, run to keep a server running.
 *
 * It starts the server from one of the installation's versions (`headcount.service.slots`), passes on what it
 * writes, asks it now and then whether it answers, and starts it again when it crashes, hangs or asks for it.
 * An update is accepted once it has answered for a while, and given up for the version before it when it fails
 * too often. The databases are copied before it is first run, while no server has them open. When the version
 * before it then cannot run on what the update made of them, they are put back, and no server is started until
 * that is done.
 *
 * The server is started attached (`headcount.host.attached`): its standard input is the leash. When the service
 * itself dies the server stops as if asked to.
 */
module headcount.service.supervisor;

import core.atomic : atomicLoad, atomicStore;
import core.thread : Thread;
import core.time : Duration, MonoTime, minutes, msecs, seconds;
import std.conv : to;
import std.stdio : File;

import headcount.host.attached : START_AGAIN;
import headcount.process : Proc;
import headcount.service.slots : Launch, MOST_FAILURES, Slots;

/// What a server writes once it answers, before the address it answers at.
enum ANSWERING = "Headcount is answering at ";

/// What a server writes when somebody asked it to stop. One that ends without a word has failed, whatever it exits with.
enum ASKED_TO_STOP = "Headcount was asked to stop.";

/// The variable that tells a server the installation whose service runs it.
enum ROOT_VARIABLE = "HEADCOUNT_SERVICE_ROOT";

// How a run of the server ended.
private enum End
{
    stopped, // because it or its service was told to
    again, // it is to be started again
    failed, // it crashed, hung, or never answered
}

// What the thread that reads a server's output passes on.
private final class Said
{
    private shared ushort port_;
    private shared bool stopping_;

    ushort port() const => atomicLoad(port_);
    bool stopping() const => atomicLoad(stopping_);

    void heard(const(char)[] line)
    {
        import std.algorithm : startsWith;
        import std.string : lastIndexOf;

        if (line == ASKED_TO_STOP) atomicStore(stopping_, true);
        if (!line.startsWith(ANSWERING)) return;
        auto address = line[ANSWERING.length .. $];
        foreach (i, c; address)
            if (c == ' ')
            {
                address = address[0 .. i];
                break;
            }
        try atomicStore(port_, address[address.lastIndexOf(':') + 1 .. $].to!ushort);
        catch (Exception) {}
    }
}

/// A server that was started, with this process's ends of its input and of its output.
struct Running
{
    Proc process;
    File input, output;
}

final class Supervisor
{
    Slots slots;
    void delegate(const(char)[]) log; /// takes each line, the service's own and the server's
    Running delegate(int slot) start; /// starts the server of a slot
    string delegate(int slot, string version_) copyDatabases; /// has the server of a slot copy its databases before an update to a version, and returns where; throws when it cannot
    void delegate(int slot, string copies) putBack; /// has the server of a slot put such copies back; throws when it cannot
    Duration soak = 60.seconds; /// how long an update must have answered to be accepted
    Duration patience = 2.minutes; /// how long a server may not answer before it is taken for hung
    Duration starting = 15.minutes; /// how long it may take to answer at all: a new version may have a database to change
    Duration stopping = 90.seconds; /// how long it may take to stop once asked
    Duration between = 10.seconds; /// from one question to the next
    Duration backoff = 1.seconds; /// the wait after a failure, doubled with each up to 32 times this
    private Duration poll = 100.msecs;
    private shared bool told;

    this(Slots slots, void delegate(const(char)[]) log)
    {
        this.slots = slots;
        this.log = log;
    }

    /// Have the server stopped and `run` return. May be called from another thread or a signal handler.
    void stop() nothrow @nogc
    {
        atomicStore(told, true);
    }

    /// Keep the server running until it stops of its own accord or the service is told to stop. Returns the exit code of the service.
    int run()
    {
        uint streak;
        while (!atomicLoad(told))
        {
            const launch = slots.next();
            if (launch.gaveUp)
            {
                say("gave up version " ~ slots.versionOf(launch.gaveUp) ~ ": back to version " ~ slots.versionOf(launch.slot));
                streak = 0; // Those failures were not this version's.
            }
            if (launch.trial && !slots.copies.length && !prepared(launch.slot)) continue;
            if (slots.restoring && !undo(launch.slot))
            {
                // With only some of them put back, a server would make new ones for those that are missing, or mix old with new.
                pause(++streak);
                continue;
            }
            say("starting version " ~ slots.versionOf(launch.slot) ~ (launch.trial ? ", on trial" : ""));
            bool proved;
            final switch (watch(launch, proved))
            {
            case End.stopped:
                say("the server has stopped, and so does its service");
                return 0;
            case End.again:
                // An update that keeps starting again would otherwise be on trial for ever.
                if (launch.trial && !proved) slots.failed();
                streak = 0;
                break;
            case End.failed:
                if ((launch.trial || launch.returning) && !proved) slots.failed();
                // One that had been answering is started again at once; one that fails as it starts is given longer each time.
                streak = proved ? 0 : streak + 1;
                pause(streak);
                break;
            }
        }
        return 0;
    }

    // Wait before another try, longer the more have failed in a row, unless the service is told to stop.
    private void pause(uint streak)
    {
        import std.algorithm : min;

        const wait = backoff * (1 << min(streak, 5));
        for (const until = MonoTime.currTime + wait; MonoTime.currTime < until && !atomicLoad(told);) Thread.sleep(min(poll, wait));
    }

    // Copy the databases before an update is first run. Without room for that it is not run at all.
    private bool prepared(int slot)
    {
        if (copyDatabases is null) return true;
        try
        {
            slots.copied(copyDatabases(slots.good, slots.versionOf(slot)));
            say("the databases are copied to " ~ slots.copies);
            return true;
        }
        catch (Exception e)
        {
            say("version " ~ slots.versionOf(slot) ~ " is not tried, because the databases could not be copied first: " ~ e.msg);
            slots.giveUp();
            return false;
        }
    }

    // The version before a failed update does not run either: it may be what the update did to the databases.
    private bool undo(int slot)
    {
        try
        {
            if (putBack !is null) putBack(slot, slots.copies);
            say("the databases are again as they were before the update");
            slots.restored();
            return true;
        }
        catch (Exception e)
        {
            say("the databases could not be put back from " ~ slots.copies ~ ", so the server stays down until they are: " ~ e.msg);
            return false;
        }
    }

    private void say(string line)
    {
        log("[service] " ~ line);
    }

    // Run the server from a slot until it ends. `proved` tells whether it answered for long enough to be trusted.
    private End watch(Launch launch, out bool proved)
    {
        Running server;
        try server = start(launch.slot);
        catch (Exception e)
        {
            say("it could not be started: " ~ e.msg);
            return End.failed;
        }
        import std.string : stripRight;

        auto said = new Said;
        auto output = server.output;
        auto reader = new Thread({
            try
                foreach (raw; output.byLine)
                {
                    const line = raw.stripRight; // Windows ends a line with two characters.
                    said.heard(line);
                    log(line);
                }
            catch (Exception) {}
        });
        reader.isDaemon = true;
        reader.start();
        scope (exit)
        {
            shut(server.input);
            // What it wrote last is worth having. A program of its own that lives on may hold the stream open, and is not waited for.
            for (int i; reader.isRunning && i < 20; i++) Thread.sleep(poll);
        }

        const began = MonoTime.currTime;
        MonoTime answered = began, ask = began, since, asked;
        for (;; Thread.sleep(poll))
        {
            int code;
            if (server.process.tryWait(code))
            {
                if (atomicLoad(told)) return End.stopped;
                if (code == START_AGAIN) return End.again;
                // What it wrote last may still be on its way here.
                for (int i; code == 0 && reader.isRunning && i < 20; i++) Thread.sleep(poll);
                if (code == 0 && said.stopping) return End.stopped;
                say("the server ended with code " ~ code.to!string);
                return End.failed;
            }
            auto now = MonoTime.currTime;
            if (atomicLoad(told))
            {
                if (asked == MonoTime.init)
                {
                    asked = now;
                    say("stopping the server");
                    try
                    {
                        server.input.writeln("stop");
                        server.input.flush();
                    }
                    catch (Exception) {} // It has just ended.
                }
                else if (now - asked >= stopping)
                {
                    say("it did not stop in " ~ stopping.toString ~ " and was ended");
                    end(server);
                    return End.stopped;
                }
                continue;
            }
            if (!said.port)
            {
                if (now - began < starting) continue;
                say("it did not answer within " ~ starting.toString ~ " and was ended");
                end(server);
                return End.failed;
            }
            if (now < ask) continue;
            if (answers(said.port))
            {
                now = answered = MonoTime.currTime;
                if (since == MonoTime.init) since = now;
                if (!proved && now - since >= soak)
                {
                    proved = true;
                    slots.accept(launch.slot);
                    if (launch.trial) say("version " ~ slots.versionOf(launch.slot) ~ " is accepted");
                }
            }
            else if (MonoTime.currTime - answered >= patience)
            {
                say("it has not answered for " ~ patience.toString ~ " and was ended");
                end(server);
                return End.failed;
            }
            ask = MonoTime.currTime + between;
        }
    }

    private static void shut(ref File file) nothrow
    {
        try file.close();
        catch (Exception) {} // Its other end has gone, and what it still held with it.
    }

    private static void end(Running server)
    {
        server.process.kill();
        server.process.wait();
    }

    // Whether the server answers a request at all: it takes in connections, looks a token up among its sign-ins, and its thread is not
    // stuck. The token is nobody's, so the answer is 401, or the bare 404 of a server that is public.
    private bool answers(ushort port)
    {
        import std.algorithm : startsWith;
        import std.array : replicate;
        import std.socket : InternetAddress, SocketOption, SocketOptionLevel, TcpSocket;

        try
        {
            auto socket = new TcpSocket;
            scope (exit) socket.close();
            socket.setOption(SocketOptionLevel.SOCKET, SocketOption.RCVTIMEO, 10.seconds);
            socket.setOption(SocketOptionLevel.SOCKET, SocketOption.SNDTIMEO, 10.seconds);
            socket.connect(new InternetAddress("127.0.0.1", port));
            socket.send("GET /api/auth/me HTTP/1.1\r\nHost: 127.0.0.1:" ~ port.to!string ~ "\r\nAuthorization: Bearer hc_sess_" ~ replicate("0", 43)
                ~ "\r\nConnection: close\r\n\r\n");
            char[64] head;
            const got = socket.receive(head[]);
            return got > 0 && (head[0 .. got].startsWith("HTTP/1.1 401") || head[0 .. got].startsWith("HTTP/1.1 404"));
        }
        catch (Exception) return false;
    }
}

unittest
{
    import std.algorithm : canFind, count;
    import std.file : write;
    import std.path : baseName, buildPath;
    import std.process : pipe;
    import std.socket : InternetAddress, SocketShutdown, TcpSocket;
    import headcount.service.slots : clear, copyInto, PROGRAM, testFolder;

    // What the servers below answer with, until they are told to be silent.
    shared bool silent;
    auto listener = new TcpSocket;
    listener.bind(new InternetAddress("127.0.0.1", 0));
    listener.listen(8);
    const port = (cast(InternetAddress) listener.localAddress).port;
    auto answering = new Thread({
        try
            for (;;)
            {
                auto peer = listener.accept();
                scope (exit) peer.close();
                char[1024] room;
                if (peer.receive(room[]) <= 0) return;
                if (!atomicLoad(silent)) peer.send("HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\n\r\n{}");
                peer.shutdown(SocketShutdown.BOTH);
            }
        catch (Exception) {}
    });
    answering.isDaemon = true;
    answering.start();
    scope (exit)
    {
        // Accepting ends with a caller who says nothing.
        auto last = new TcpSocket(new InternetAddress("127.0.0.1", port));
        last.close();
        answering.join();
        listener.close();
    }

    const root = testFolder("service");
    scope (exit) clear(root);
    write(buildPath(root, PROGRAM), "");
    auto slots = new Slots(root);
    slots.install([PROGRAM], "1");
    void update(string version_)
    {
        const at = slots.workspace;
        copyInto(slots.folder(1), at);
        slots.stage(at, version_);
    }

    string[] lines;
    auto lock = new Object;
    string[] scripts; // what the server does on each start in turn; the last again and again
    size_t starts;
    // A shell stands in for the server: "up" says it answers, "asked" that it was asked to stop, "leash" waits for a word on its input, a number is its exit code.
    Supervisor service(string[] each...)
    {
        scripts = each.dup;
        starts = 0;
        lines = null;
        auto s = new Supervisor(slots, (const(char)[] line) { synchronized (lock) lines ~= line.idup; });
        s.poll = 5.msecs;
        s.between = 10.msecs;
        s.soak = 60.msecs;
        s.backoff = 1.msecs;
        s.patience = 150.msecs;
        s.start = (int slot) {
            import std.string : split;

            const script = scripts[starts < scripts.length ? starts : $ - 1];
            starts++;
            string command;
            foreach (step; script.split)
            {
                version (Windows) enum AND = "&", LEASH = "set /p word=";
                else enum AND = ";", LEASH = "read word";
                if (command.length) command ~= AND;
                command ~= step == "up" ? "echo " ~ ANSWERING ~ "http://127.0.0.1:" ~ port.to!string : step == "asked" ? "echo " ~ ASKED_TO_STOP : step == "leash" ? LEASH : "exit " ~ step;
            }
            auto input = pipe(), output = pipe();
            version (Windows) const shell = ["cmd", "/c", command];
            else const shell = ["sh", "-c", command];
            return Running(Proc.start(shell, input.readEnd, output.writeEnd, output.writeEnd), input.writeEnd, output.readEnd);
        };
        return s;
    }

    bool said(string line) => lines.canFind("[service] " ~ line);
    // Tell a service to stop once something has come of it.
    void stopOnce(Supervisor s, bool delegate() come)
    {
        auto stopper = new Thread({
            foreach (i; 0 .. 2000)
            {
                bool now;
                synchronized (lock) now = come();
                if (now) break;
                Thread.sleep(5.msecs);
            }
            s.stop();
        });
        stopper.start();
        assert(s.run() == 0);
        stopper.join();
    }

    // A server that was asked to stop ends its service; one that wants to be started again is; what it says is passed on.
    auto s = service("up 42", "asked 0");
    assert(s.run() == 0 && starts == 2 && lines.count!(l => l == "[service] starting version 1") == 2
        && lines.canFind!(l => l.canFind("answering at")) && lines[$ - 1] == "[service] the server has stopped, and so does its service", lines.to!string);

    // One that ends without having been asked to is started again, whatever it exits with.
    s = service("up 0", "asked 0");
    assert(s.run() == 0 && starts == 2 && said("the server ended with code 0"), lines.to!string);

    // Told to stop, the service lets its server do so. One that crashed was started again.
    s = service("3", "up leash 0");
    stopOnce(s, () => lines.canFind!(l => l.canFind("answering at")));
    assert(starts == 2 && said("the server ended with code 3") && said("stopping the server"), lines.to!string);
    // One that does not stop is ended.
    s = service("up leash leash 0");
    s.stopping = 50.msecs;
    stopOnce(s, () => lines.canFind!(l => l.canFind("answering at")));
    assert(lines.canFind!(l => l.canFind("it did not stop in")), lines.to!string);

    // An update that keeps failing is given up for the version before it, whether it crashes, ends as if all were well, keeps
    // starting again, is silent, or never comes up.
    foreach (wrong; ["up 7", "0", "up 42", "leash", "up leash"])
    {
        update("2");
        atomicStore(silent, wrong == "up leash");
        scope (exit) atomicStore(silent, false);
        s = service(wrong, wrong, wrong, "asked 0");
        s.starting = 100.msecs;
        s.soak = 10.seconds;
        assert(s.run() == 0 && starts == MOST_FAILURES + 1 && lines.count("[service] starting version 2, on trial") == MOST_FAILURES
            && said("gave up version 2: back to version 1") && slots.good == 1 && slots.rejected == "2" && !slots.waiting, wrong ~ lines.to!string);
    }

    // One that answers for long enough is accepted, and is not given up for what happens to it later.
    update("3");
    s = service("5", "up leash 5", "asked 0");
    auto nudge = s.start;
    File input;
    s.start = (int slot) {
        auto server = nudge(slot);
        if (starts == 2) input = server.input;
        return server;
    };
    auto keep = s.log;
    s.log = (const(char)[] line) {
        keep(line);
        if (line != "[service] version 3 is accepted") return;
        // It crashes now.
        input.writeln("now");
        input.flush();
    };
    assert(s.run() == 0 && starts == 3 && slots.good == 2 && said("version 3 is accepted") && lines.canFind("[service] starting version 3"), lines.to!string);

    // The databases are copied before an update is first run, by the version that runs now. Here one text stands for them all.
    string data = "old", kept;
    int copying;
    Supervisor withData(string[] each...)
    {
        auto made = service(each);
        made.copyDatabases = (int slot, string version_) {
            copying++;
            assert(slot == slots.good);
            kept = data;
            return "before-" ~ version_;
        };
        made.putBack = (int slot, string copies) {
            assert(slot == slots.good && copies == "before-4", copies);
            data = kept;
        };
        return made;
    }

    // An update that changes them and fails: the version before it runs on what there is, and nothing written since is lost.
    void changing(Supervisor of)
    {
        auto run = of.start;
        of.start = (int slot) {
            if (slot != slots.good) data = "changed";
            return run(slot);
        };
    }

    slots.accept(1);
    void updateTo4()
    {
        const at = slots.workspace;
        copyInto(slots.folder(slots.good), at);
        slots.stage(at, "4");
    }

    updateTo4();
    s = withData("7", "7", "7", "up leash 0");
    changing(s);
    stopOnce(s, () => lines.canFind!(l => l.canFind("starting version 1")) && !slots.copies.length);
    assert(copying == 1 && data == "changed" && starts == MOST_FAILURES + 1 && !slots.copies.length, lines.to!string);
    // When that version cannot run on them, they are put back, once.
    data = "old";
    updateTo4();
    s = withData("7", "7", "7", "8", "8", "8", "up leash 0");
    changing(s);
    stopOnce(s, () => starts == 2 * MOST_FAILURES + 1 && lines[$ - 1].canFind("answering at"));
    assert(copying == 2 && data == "old" && said("the databases are again as they were before the update") && !slots.copies.length, lines.to!string);
    // When that is cut short, here with one of two back and the other missing, no server is started until it is finished, also by the next service.
    {
        import std.file : exists, readText;
        import headcount.service.update : beforeLastMove, copyAside, putBack;
        import d2sqlite3 : Database;

        const names = ["one.db", "two.db"];
        string[string] places;
        foreach (name; names)
        {
            places[name] = buildPath(root, name);
            auto db = Database(places[name]);
            db.run("CREATE TABLE t(x); INSERT INTO t VALUES ('" ~ name ~ "')");
            db.close();
        }
        updateTo4();
        s = service("7", "7", "7", "8");
        string made;
        s.copyDatabases = (int slot, string version_) => made = copyAside(places, buildPath(root, "backups"), version_);
        auto run = s.start;
        s.start = (int slot) {
            if (slot != slots.good)
                foreach (path; places) write(path, "ruined");
            return run(slot);
        };
        int moves;
        s.putBack = (int slot, string copies) { putBack(copies); };
        beforeLastMove = (string path) {
            if (++moves < 2) return;
            // Whoever makes a new one now is not mistaken for the restore.
            if (!path.exists) write(path, "made meanwhile");
            throw new Exception("disk full");
        };
        scope (exit) beforeLastMove = null;
        stopOnce(s, () => lines.count!(l => l.canFind("disk full")) >= 2);
        assert(starts == 2 * MOST_FAILURES && slots.copies == made && lines.canFind!(l => l.canFind("the server stays down until they are")), lines.to!string);
        slots = new Slots(root);
        assert(slots.restoring);
        s = service("up leash 0");
        s.putBack = (int slot, string copies) { putBack(copies); };
        stopOnce(s, () => lines.canFind!(l => l.canFind("disk full")));
        assert(!starts && slots.restoring, lines.to!string);
        beforeLastMove = null;
        s = service("up leash 0");
        s.putBack = (int slot, string copies) { putBack(copies); };
        stopOnce(s, () => lines.canFind!(l => l.canFind("answering at")));
        assert(starts == 1 && !slots.restoring && !slots.copies.length && said("the databases are again as they were before the update"), lines.to!string);
        foreach (name, path; places)
        {
            auto db = Database(path);
            scope (exit) db.close();
            assert(db.execute("SELECT x FROM t").oneValue!string == name && readText(path ~ ".replaced-" ~ made.baseName) == "ruined");
        }
    }
    // Without a copy there is no update.
    updateTo4();
    s = withData("asked 0");
    s.copyDatabases = (int slot, string version_) {
        if (version_.length) throw new Exception("disk full");
        return "";
    };
    assert(s.run() == 0 && starts == 1 && slots.good == 1 && slots.rejected == "4" && !slots.waiting && lines.canFind!(l => l.canFind("disk full")), lines.to!string);
}

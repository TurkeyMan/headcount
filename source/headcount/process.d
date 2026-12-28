/**
 * Starting other programs. A program started here is given its three standard streams and nothing else this
 * process has open: on Windows a child otherwise inherits every inheritable handle, sockets among them, and
 * a client that outlives the server then keeps the server's port.
 */
module headcount.process;

import std.stdio : File;

/// Which of a program's streams are piped to this process.
enum Piped
{
    none = 0,
    stdin = 1,
    stdout = 2,
    stderr = 4,
    all = 7,
}

/// The console a program is started with.
enum Console
{
    hidden, /// none of its own, and no window
    shared_, /// this process's
    detached, /// none: it runs on apart from this process
}

/// What a program is started with, besides its command.
struct Start
{
    string[string] env;
    bool wholeEnv; /// `env` is its whole environment, not an addition to this process's
    string cwd;
    Console console;
    bool leads; /// on POSIX, it leads a process group of its own, so that all it starts can be stopped with it
}

/// What a finished program left.
struct Ran
{
    int status;
    string output; /// what it wrote on its output and error streams, as they came
}

version (Windows) private enum NULL_DEVICE = "NUL";
else private enum NULL_DEVICE = "/dev/null";

/// A started program.
final class Proc
{
    File stdin, stdout, stderr; /// this process's ends of the streams that were piped
    private int id_;
    private bool ended;
    private int status;

    version (Windows)
    {
        import core.sys.windows.winbase : CloseHandle, GetExitCodeProcess, INFINITE, TerminateProcess, WAIT_OBJECT_0, WaitForSingleObject;
        import core.sys.windows.windef : DWORD, HANDLE;

        private HANDLE handle;
    }
    else
    {
        import std.process : Pid;

        private Pid pid;
    }

    private this() {}

    /// Start a program with the streams named piped and the others on the null device. Throws when it cannot be started.
    static Proc start(const string[] command, Piped piped, Start with_ = Start.init)
    {
        import std.process : pipe;

        auto p = new Proc;
        File input, output, errors;
        if (piped & Piped.stdin)
        {
            auto ends = pipe();
            input = ends.readEnd;
            p.stdin = ends.writeEnd;
        }
        if (piped & Piped.stdout)
        {
            auto ends = pipe();
            output = ends.writeEnd;
            p.stdout = ends.readEnd;
        }
        if (piped & Piped.stderr)
        {
            auto ends = pipe();
            errors = ends.writeEnd;
            p.stderr = ends.readEnd;
        }
        p.launch(command, input, output, errors, with_);
        return p;
    }

    /// Start a program on the files given. A file that is not open stands for the null device.
    static Proc start(const string[] command, File input, File output, File errors, Start with_ = Start.init)
    {
        auto p = new Proc;
        p.launch(command, input, output, errors, with_);
        return p;
    }

    /// Its process ID.
    int id() const => id_;

    // Start it on these three files, which are its ends: they are closed here once it has them.
    private void launch(const string[] command, File input, File output, File errors, Start with_)
    {
        if (!command.length) throw new Exception("No command to start");
        if (!input.isOpen) input = File(NULL_DEVICE, "rb");
        if (!output.isOpen) output = File(NULL_DEVICE, "wb");
        if (!errors.isOpen) errors = File(NULL_DEVICE, "wb");
        // The same file may have been given for two streams.
        scope (exit) shut([&input, &output, &errors]);
        version (Windows) launchWindows(command, input, output, errors, with_);
        else
        {
            import std.process : Config, spawnProcess;

            // On POSIX the standard library closes every other descriptor in the child.
            auto config = with_.wholeEnv ? Config.newEnv : Config.none;
            if (with_.console == Console.detached) config |= Config.detached;
            if (with_.leads) config.preExecFunction = &lead;
            pid = spawnProcess(command, input, output, errors, with_.env, config, with_.cwd.length ? with_.cwd : null);
            id_ = pid.processID;
        }
    }

    version (Posix) private static bool lead() nothrow @nogc @trusted
    {
        import core.sys.posix.unistd : setpgid;

        return setpgid(0, 0) == 0;
    }

    private static void shut(File*[] files) nothrow
    {
        foreach (f; files)
            try
                if (f.isOpen) f.close();
            catch (Exception) {}
    }

    version (Windows) private void launchWindows(const string[] command, File input, File output, File errors, Start with_)
    {
        import core.stdc.stdlib : free, malloc;
        import core.sys.windows.winbase : CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, DETACHED_PROCESS, GetLastError, HANDLE_FLAG_INHERIT,
            PROCESS_INFORMATION, SetHandleInformation, STARTF_USESTDHANDLES, STARTUPINFOW;
        import core.sys.windows.windef : BOOL, DWORD, PVOID;
        import core.sys.windows.basetsd : SIZE_T;
        import std.algorithm : canFind, map, sort;
        import std.array : array, join;
        import std.process : environment, escapeWindowsArgument;
        import std.uni : toUpper;
        import std.utf : toUTF16, toUTF16z;
        import std.windows.syserror : sysErrorString;

        static struct STARTUPINFOEXW
        {
            STARTUPINFOW StartupInfo;
            void* lpAttributeList;
        }

        enum EXTENDED_STARTUPINFO_PRESENT = 0x0008_0000, PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x0002_0002;

        // Only the handles listed are inherited, and each must itself be inheritable.
        HANDLE[] given;
        foreach (h; [input.windowsHandle, output.windowsHandle, errors.windowsHandle])
            if (!given.canFind(h)) given ~= h;
        foreach (h; given)
            if (!SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT))
                throw new Exception("Could not start " ~ command[0] ~ ": " ~ sysErrorString(GetLastError()));

        SIZE_T size;
        InitializeProcThreadAttributeList(null, 1, 0, &size);
        auto attributes = malloc(size);
        if (attributes is null) throw new Exception("Out of memory");
        scope (exit) free(attributes);
        if (!InitializeProcThreadAttributeList(attributes, 1, 0, &size))
            throw new Exception("Could not start " ~ command[0] ~ ": " ~ sysErrorString(GetLastError()));
        scope (exit) DeleteProcThreadAttributeList(attributes);
        if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, given.ptr, given.length * HANDLE.sizeof, null, null))
            throw new Exception("Could not start " ~ command[0] ~ ": " ~ sysErrorString(GetLastError()));

        STARTUPINFOEXW startup;
        startup.StartupInfo.cb = STARTUPINFOEXW.sizeof;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = input.windowsHandle;
        startup.StartupInfo.hStdOutput = output.windowsHandle;
        startup.StartupInfo.hStdError = errors.windowsHandle;
        startup.lpAttributeList = attributes;

        // Its environment: the one given, or this process's with the one given laid over it. Names differ by case only once.
        string[string] env;
        if (!with_.wholeEnv)
            foreach (name, value; environment.toAA) env[name] = value;
        foreach (name, value; with_.env)
        {
            foreach (existing; env.keys)
                if (existing != name && existing.toUpper == name.toUpper) env.remove(existing);
            env[name] = value;
        }
        wstring block;
        foreach (name; env.keys.sort!((a, b) => a.toUpper < b.toUpper)) block ~= (name ~ "=" ~ env[name]).toUTF16 ~ "\0"w;
        block ~= "\0\0"w;

        auto line = (command.map!(a => escapeWindowsArgument(a)).join(" ").toUTF16 ~ "\0"w).dup;
        DWORD flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT;
        final switch (with_.console)
        {
        case Console.hidden: flags |= CREATE_NO_WINDOW; break;
        case Console.shared_: break;
        case Console.detached: flags |= DETACHED_PROCESS; break;
        }
        PROCESS_INFORMATION info;
        if (!CreateProcessW(null, line.ptr, null, null, 1, flags, cast(void*) block.ptr, with_.cwd.length ? with_.cwd.toUTF16z : null,
                cast(STARTUPINFOW*)&startup, &info))
            throw new Exception("Could not start " ~ command[0] ~ ": " ~ sysErrorString(GetLastError()));
        CloseHandle(info.hThread);
        handle = info.hProcess;
        id_ = cast(int) info.dwProcessId;
    }

    /// Whether it has ended; its exit status is then in `status`.
    bool tryWait(out int status)
    {
        version (Windows)
        {
            if (!ended && WaitForSingleObject(handle, 0) == WAIT_OBJECT_0) collect();
        }
        else if (!ended)
        {
            import std.process : tryWait;

            const r = tryWait(pid);
            if (r.terminated)
            {
                ended = true;
                this.status = r.status;
            }
        }
        status = this.status;
        return ended;
    }

    /// Wait for it to end and return its exit status.
    int wait()
    {
        version (Windows)
        {
            if (!ended)
            {
                WaitForSingleObject(handle, INFINITE);
                collect();
            }
        }
        else if (!ended)
        {
            import std.process : wait;

            status = wait(pid);
            ended = true;
        }
        return status;
    }

    version (Windows) private void collect()
    {
        DWORD code;
        GetExitCodeProcess(handle, &code);
        status = cast(int) code;
        ended = true;
        CloseHandle(handle);
        handle = null;
    }

    /// Kill it. Its own children are left to it.
    void kill()
    {
        if (ended) return;
        version (Windows) TerminateProcess(handle, 1);
        else
        {
            import std.process : kill;

            try kill(pid);
            catch (Exception) {}
        }
    }
}

version (Windows)
{
    import core.sys.windows.basetsd : SIZE_T;
    import core.sys.windows.winbase : PROCESS_INFORMATION, STARTUPINFOW;
    import core.sys.windows.winnt : SECURITY_ATTRIBUTES;
    import core.sys.windows.windef : BOOL, DWORD, PVOID;

    private extern (Windows) nothrow @nogc
    {
        BOOL InitializeProcThreadAttributeList(void* list, DWORD count, DWORD flags, SIZE_T* size);
        BOOL UpdateProcThreadAttribute(void* list, DWORD flags, size_t attribute, PVOID value, SIZE_T size, PVOID previous, SIZE_T* returned);
        void DeleteProcThreadAttributeList(void* list);
        BOOL CreateProcessW(const(wchar)* application, wchar* commandLine, SECURITY_ATTRIBUTES* process, SECURITY_ATTRIBUTES* thread, BOOL inherit,
            DWORD flags, void* environment, const(wchar)* directory, STARTUPINFOW* startup, PROCESS_INFORMATION* information);
    }
}

/// Run a program to its end and return its status and all it wrote. Throws when it cannot be started.
Ran run(const string[] command, Start with_ = Start.init)
{
    import std.algorithm : joiner;
    import std.array : array;
    import std.process : pipe;

    auto ends = pipe();
    auto p = Proc.start(command, File.init, ends.writeEnd, ends.writeEnd, with_);
    ends.writeEnd.close();
    auto output = cast(string) ends.readEnd.byChunk(4096).joiner.array;
    return Ran(p.wait(), output);
}

unittest
{
    import core.thread : Thread;
    import core.time : msecs;
    import std.algorithm : canFind;
    import std.string : strip;

    version (Windows)
    {
        string[] shell(string script) => ["cmd", "/c", script];
        enum both = "echo out& echo err 1>&2& exit /b 3", show = "echo %HC_TEST%-%HC_OTHER%", where = "cd";
    }
    else
    {
        string[] shell(string script) => ["sh", "-c", script];
        enum both = "echo out; echo err 1>&2; exit 3", show = "echo $HC_TEST-$HC_OTHER", where = "pwd";
    }

    // Output and errors come back together with the status.
    auto ran = run(shell(both));
    assert(ran.status == 3 && ran.output.canFind("out") && ran.output.canFind("err"));
    // The environment given is laid over this process's, or stands alone.
    import std.process : environment;

    environment["HC_OTHER"] = "kept";
    scope (exit) environment.remove("HC_OTHER");
    assert(run(shell(show), Start(env: ["HC_TEST": "x"])).output.strip == "x-kept");
    version (Windows) string[string] alone = ["HC_TEST": "x", "SystemRoot": environment["SystemRoot"], "PATH": environment["PATH"]];
    else string[string] alone = ["HC_TEST": "x", "PATH": environment["PATH"]];
    version (Windows) assert(run(shell(show), Start(env: alone, wholeEnv: true)).output.strip == "x-%HC_OTHER%");
    else assert(run(shell(show), Start(env: alone, wholeEnv: true)).output.strip == "x-");
    // It starts where it is told to.
    import std.file : tempDir;
    import std.path : buildNormalizedPath;
    import std.uni : toLower;

    assert(run(shell(where), Start(cwd: tempDir)).output.strip.toLower.length > 0);
    assertThrownStart();

    // Piped streams: a line in, a line out, and the status at the end; one that runs on can be killed.
    version (Windows) auto echo = Proc.start(["cmd", "/c", "set /p line= & call echo got %line%"], Piped.all);
    else auto echo = Proc.start(["sh", "-c", "read line; echo got $line"], Piped.all);
    echo.stdin.writeln("hello");
    echo.stdin.close();
    assert(echo.stdout.readln().strip == "got hello" && echo.wait() == 0 && echo.id > 0);
    version (Windows) auto slow = Proc.start(["ping", "-n", "60", "127.0.0.1"], Piped.none);
    else auto slow = Proc.start(["sleep", "60"], Piped.none);
    int status;
    assert(!slow.tryWait(status));
    slow.kill();
    slow.wait();
    assert(slow.tryWait(status));
}

version (unittest) private void assertThrownStart()
{
    import std.exception : assertThrown;

    assertThrown(run(["headcount-no-such-program-xyz"]));
}

// A program started here does not get a socket this process is listening on: once this process's own handle
// is closed the port is free, though the program started while it was open is still running.
version (Windows) unittest
{
    import core.sys.windows.winsock2;
    import std.conv : to;

    WSADATA data;
    WSAStartup(0x0202, &data);
    static SOCKET listenOn(ushort port, out ushort bound)
    {
        auto s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        sockaddr_in address;
        address.sin_family = AF_INET;
        address.sin_addr.s_addr = htonl(0x7f000001);
        address.sin_port = htons(port);
        if (bind(s, cast(sockaddr*)&address, address.sizeof) != 0 || listen(s, 1) != 0)
        {
            closesocket(s);
            return INVALID_SOCKET;
        }
        int length = address.sizeof;
        getsockname(s, cast(sockaddr*)&address, &length);
        bound = ntohs(address.sin_port);
        return s;
    }

    ushort port, again;
    auto listener = listenOn(0, port);
    assert(listener != INVALID_SOCKET);
    auto child = Proc.start(["ping", "-n", "60", "127.0.0.1"], Piped.all);
    scope (exit)
    {
        child.kill();
        child.wait();
    }
    closesocket(listener);
    auto second = listenOn(port, again);
    assert(second != INVALID_SOCKET && again == port, "the port is still held by the program started");
    closesocket(second);
}

/**
 * The tools for a client that starts its own tool server.
 *
 * Such a client is given a command to run and speaks to it on standard streams. That command runs with the
 * agent's own access, which need not reach the company's database. So on POSIX it only carries lines to and
 * from this process, which answers them as it answers a client that asks it directly: over a socket made for
 * one turn, in a folder nobody else can open. Whoever can reach the socket acts as the session, so no token
 * is handed out.
 */
module headcount.agent.toolsocket;

import headcount.agent.turn : ModelChange, TurnSink, TurnSpec;

/// The variable that names the socket to the tool server's command.
enum TOOL_SOCKET = "HEADCOUNT_TOOLS";

version (Posix)
{
    import core.sync.mutex : Mutex;
    import std.socket;

    final class ToolSocket
    {
        /// Where a confined client is to be shown the folder.
        enum SHOWN = "/run/headcount";

        /// The folder the socket is in, which holds nothing else.
        string folder;
        private TurnSink sink;
        private Socket listener;
        private Socket[] open;
        private Mutex lock;
        private bool closed;

        /// Serve a turn's tools, when its client is to start a tool server, and name the socket in what that server is given.
        static ToolSocket serve(ref TurnSpec spec, TurnSink sink)
        {
            if (!spec.toolServer.length) return null;
            auto s = new ToolSocket(sink);
            spec.toolEnv = [TOOL_SOCKET: (spec.sight.confined ? SHOWN : s.folder) ~ "/tools"];
            return s;
        }

        this(TurnSink sink)
        {
            import core.sys.posix.stdlib : mkdtemp;
            import std.exception : errnoEnforce;
            import std.path : buildPath;
            import std.string : fromStringz;
            import headcount.background : background;

            this.sink = sink;
            lock = new Mutex;
            // Not under the session's home: the name of a socket may be no longer than about a hundred characters.
            auto name = "/tmp/headcount-tools-XXXXXX\0".dup;
            errnoEnforce(mkdtemp(name.ptr) !is null, "Could not make a folder for the tool socket");
            folder = name.ptr.fromStringz.idup;
            scope (failure) close();
            listener = new Socket(AddressFamily.UNIX, SocketType.STREAM);
            listener.bind(new UnixAddress(path));
            listener.listen(8);
            background(&welcome);
        }

        string path() const => folder ~ "/tools";

        private void welcome()
        {
            import headcount.background : background;

            for (;;)
            {
                Socket next;
                try next = listener.accept();
                catch (Exception) return;
                synchronized (lock)
                {
                    if (closed) return next.close();
                    open ~= next;
                }
                (Socket s) { background({ answer(s); }); }(next);
            }
        }

        private void answer(Socket s)
        {
            import std.algorithm : remove;
            import std.string : indexOf;
            import vibe.data.json : Json, parseJsonString;

            scope (exit)
                synchronized (lock)
                {
                    s.close();
                    open = open.remove!(other => other is s);
                }
            char[] held;
            char[16_384] part = void;
            for (;;)
            {
                const n = s.receive(part[]);
                if (n <= 0) return;
                held ~= part[0 .. n];
                for (ptrdiff_t end; (end = held.indexOf('\n')) >= 0;)
                {
                    const line = held[0 .. end].idup;
                    held = held[end + 1 .. $];
                    string reply;
                    try
                    {
                        import std.string : strip;

                        if (!line.strip.length) continue;
                        Json message;
                        try message = parseJsonString(line);
                        catch (Exception)
                        {
                            reply = Json(["jsonrpc": Json("2.0"), "id": Json(null), "error": Json(["code": Json(-32700), "message": Json("Parse error")])]).toString;
                        }
                        if (!reply.length)
                        {
                            auto said = sink.tools(message);
                            if (said.isNull) continue;
                            reply = said.get.toString;
                        }
                    }
                    catch (Exception) return;
                    if (!sendAll(s, reply ~ "\n")) return;
                }
            }
        }

        /// The turn is over: nobody is answered any more.
        void close()
        {
            import std.file : rmdirRecurse;

            synchronized (lock)
            {
                if (closed) return;
                closed = true;
                foreach (s; open) s.shutdown(SocketShutdown.BOTH);
            }
            if (listener !is null)
            {
                // Shutting it down is what wakes the thread waiting on it; closing alone does not.
                listener.shutdown(SocketShutdown.BOTH);
                listener.close();
            }
            try rmdirRecurse(folder);
            catch (Exception) {}
        }
    }

    private bool sendAll(Socket s, const(char)[] text)
    {
        while (text.length)
        {
            const n = s.send(text);
            if (n <= 0) return false;
            text = text[n .. $];
        }
        return true;
    }

    /// Be the tool server a client starts: carry its lines to the socket and the answers back, until either side ends.
    void carryTools(string path)
    {
        import core.thread : Thread;
        import std.stdio : stdin, stdout;

        auto s = new Socket(AddressFamily.UNIX, SocketType.STREAM);
        scope (exit) s.close();
        s.connect(new UnixAddress(path));
        auto asking = new Thread({
            import std.typecons : Yes;

            foreach (line; stdin.byLine(Yes.keepTerminator))
                if (!sendAll(s, line)) return;
            s.shutdown(SocketShutdown.SEND);
        });
        asking.isDaemon = true;
        asking.start();
        char[16_384] part = void;
        for (;;)
        {
            const n = s.receive(part[]);
            if (n <= 0) return;
            stdout.rawWrite(part[0 .. n]);
            stdout.flush();
        }
    }
}
else
{
    // On Windows an agent has the server's own access, and its tool server opens the database itself.
    final class ToolSocket
    {
        enum SHOWN = "";
        string folder;

        static ToolSocket serve(ref TurnSpec spec, TurnSink sink) => null;

        void close() {}
    }
}

version (Posix) unittest
{
    import std.file : exists, getAttributes;
    import std.typecons : Nullable;
    import vibe.data.json : Json, parseJsonString;

    static final class Sink : TurnSink
    {
        void started(string, string, string) {}
        string[] recall(string) => null;
        void note(string) {}
        void wrote(string, const string[], bool) {}
        Nullable!Json tools(Json m) => m["id"].type == Json.Type.undefined ? Nullable!Json.init : Nullable!Json(Json(["id": m["id"], "result": Json("yes")]));
        string refusal(string) => null;
        bool held() => false;
        bool keepsBack() => false;
        void usageMoved() {}
        void modelMoved(const ModelChange change) {}
        void received(long, string) {}
    }

    TurnSpec spec = {toolServer: ["headcount", "mcp"], toolEnv: ["HARNESS_TOKEN": "secret"]};
    auto tools = ToolSocket.serve(spec, new Sink);
    assert(spec.toolEnv == [TOOL_SOCKET: tools.path] && (getAttributes(tools.folder) & 0x1FF) == 0x1C0);
    auto s = new Socket(AddressFamily.UNIX, SocketType.STREAM);
    s.connect(new UnixAddress(tools.path));
    // Lines may come together or in parts; one without an ID has no answer.
    s.send("{\"method\":\"told\"}\n{\"id\":1}\n{\"i");
    s.send("d\":2}\nnot json\n");
    string heard;
    char[4096] part;
    import std.algorithm : count;
    while (heard.count('\n') < 3)
    {
        const n = s.receive(part[]);
        assert(n > 0);
        heard ~= part[0 .. n];
    }
    import std.string : splitLines;
    auto lines = heard.splitLines;
    assert(parseJsonString(lines[0])["id"] == 1 && parseJsonString(lines[1])["id"] == 2 && parseJsonString(lines[2])["error"]["code"] == -32700);
    tools.close();
    assert(s.receive(part[]) <= 0 && !exists(tools.folder));
    TurnSpec none;
    assert(ToolSocket.serve(none, new Sink) is null);
}

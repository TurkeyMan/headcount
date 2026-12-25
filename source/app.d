/// Command-line entry point.
module app;

import std.conv : to;
import std.stdio : stderr, stdin, writeln;
import std.typecons : Nullable;

import headcount.company : Company;
import headcount.company.context : defaultCompany;
import headcount.company.types : CannotServe, HeadcountError, StaffId, StaffKind, StaffStatus;
import headcount.db : DB, found;

enum USAGE = "usage: headcount <command>

  init                      create or migrate the company database (HARNESS_HOME)
  auth-bootstrap --username <name> [--email <address>] [--name <display>] (--as <handle> | --grant <company>:<handle>...)
                            create the server's first administrator, acting as that person in every company or as the
                            one named in each; the password is read from standard input
  serve [--config <file>] [--port 4780] [--web-dir <directory>] [--auth-db <file>] [--max 4] [--no-host] [--paused]
        [--attached]
                            run the company's agents, at most --max turns at once, and answer the web API, and the web
                            client when a directory is given; with --no-host it only answers, and with --paused all
                            agents are paused before any is started, until someone resumes them; settings are read
                            from headcount.conf beside the program, or the file named, and a flag wins over the file;
                            with --port 0 a free port is taken, and said once it answers; with --attached the server
                            belongs to the program that started it: it stops when it reads a line saying stop on standard
                            input or that input ends, and exits with 42 when it is to be started again; it exits with
                            43 when its port is taken, and with 44 when another server is running its company
  new-server [--config <file>] [--auth-db <file>]
                            make the stopped server here a server of its own, for a copy that could not tell it was
                            one: it gets a new server ID, everyone signs in again and access tokens are made anew,
                            and the pairs its companies had with others are forgotten here
  service [--log <file>] [serve's flags...]
                            keep the server of this installation running: start it again when it fails, and try an update
                            that was put in place, going back to the version before when it does not work; it writes to
                            headcount.log beside the program, or to standard output under systemd or with --log -
  backup [--before <version>] [serve's flags...]
                            copy the server's databases into a new folder in update-backups of its home, as they stand now
  restore <folder>          put them back from such a folder, while the server is stopped; those they replace stay beside them
  update <archive> [--sha256 <sum>]
  update --back             put a version, or the one before, in place for the service of this installation; it is tried
                            when the service is next started
  stop [--config <file>] [--within 60]
                            ask the server running here to stop, ending its turns so that the next one resumes them,
                            and wait for it to go
  settle [--config <file>]  make the companies of a server's home that was copied from another machine live in it: run it
                            once after the copy, before the server is first started
  mcp [--as <handle>]       serve the tools on standard input and output: as the session named by HARNESS_SESSION and
                            HARNESS_TOKEN, else as that person
  version                   say which version this is, and which libraries it runs with";

// The value of `--name value` in the arguments, removing both; null when absent.
private string flag(ref string[] args, string name)
{
    import std.algorithm : countUntil, remove;

    const at = args.countUntil("--" ~ name);
    if (at < 0) return null;
    if (at + 1 >= args.length) throw new HeadcountError("--" ~ name ~ " needs a value.");
    const value = args[at + 1];
    args = args.remove(at, at + 1);
    return value;
}

// Whether `--name` is among the arguments, removing it.
private bool toggle(ref string[] args, string name)
{
    import std.algorithm : countUntil, remove;

    const at = args.countUntil("--" ~ name);
    if (at < 0) return false;
    args = args.remove(at);
    return true;
}

private string authPath(string home, string explicit)
{
    import std.path : absolutePath, buildPath;
    import std.process : environment;

    return absolutePath(explicit.length ? explicit : environment.get("HARNESS_AUTH_DB", buildPath(home, "auth.db")));
}

/**
 * The companies a server answers for, opened: those `companies.json` in its home lists, or else the one
 * `HARNESS_HOME` names, or else the one inside its home, which is made when the home is new. `home` is where the server keeps what is its own, `HARNESS_SERVE_HOME` when that is set.
 */
private auto served(out string home)
{
    import std.file : exists;
    import std.path : buildPath;
    import std.process : environment;
    import std.string : strip;
    import headcount.company.context : resolvePath;
    import headcount.company.founding : isPlaceholder;
    import headcount.company.registry : holdHome, openAll, Opened, readRegistry;

    const explicit = environment.get("HARNESS_SERVE_HOME", null);
    if (explicit !is null && !explicit.strip.length) throw new HeadcountError("Serve home must be a nonempty path.");
    home = explicit is null ? defaultCompany().home : resolvePath(explicit);
    holdHome(home);
    const list = buildPath(home, "companies.json");
    if (exists(list)) return openAll(readRegistry(list));
    // A home that has users had companies too: without its list this is a mistake, not a new home.
    if (explicit !is null && environment.get("HARNESS_HOME", null) is null && exists(buildPath(home, "auth.db")) && !exists(defaultCompany().dbPath))
        throw new HeadcountError("Provide a companies.json registry in the Serve home, or set HARNESS_HOME for single-company operation.");
    // The empty one of a new server is the server's own, and goes once the first company is founded. One that was there is somebody's.
    const makes = explicit !is null && environment.get("HARNESS_HOME", null) is null && !exists(defaultCompany().dbPath);
    auto company = new Company(new DB(defaultCompany()));
    if (makes) company.isPlaceholder();
    return [Opened(company, nameOf(company))];
}

/**
 * The databases of the server that would run with these settings, by the names they are copied under. They are not
 * migrated; that of a server's only company is opened, to learn the company's name.
 */
private string[string] databasesOf(string authDb, out string home)
{
    import std.file : exists, readText;
    import std.path : buildPath, dirName;
    import std.process : environment;
    import headcount.company.context : CompanyContext, resolvePath;
    import headcount.company.registry : parseRegistry;

    const explicit = environment.get("HARNESS_SERVE_HOME", null);
    home = explicit.length ? resolvePath(explicit) : defaultCompany().home;
    const signIns = authPath(home, authDb);
    // A company's ID starts with a letter or a digit, so the second name cannot be one's.
    string[string] databases = ["auth.db": signIns, "_pairs.db": buildPath(signIns.dirName, "pairs.db")];
    const list = buildPath(home, "companies.json");
    if (exists(list))
        foreach (c; parseRegistry(readText(list)).companies) databases[c.id ~ ".db"] = new CompanyContext(c.home, c.id).dbPath;
    else databases[defaultCompany().id ~ ".db"] = defaultCompany().dbPath;
    return databases;
}

// Ask the server of this home to stop and wait for it to go. Its companies are not opened: this may be another version's program.
private int stopServer(long seconds)
{
    import core.thread : Thread;
    import core.time : MonoTime, msecs, dur;
    import std.file : exists;
    import std.path : buildPath;
    import std.process : environment;
    import headcount.company.context : CompanyContext, resolvePath;
    import headcount.company.host : askToStop, hostIn, processRuns;
    import headcount.company.registry : readRegistry;

    const home = environment.get("HARNESS_SERVE_HOME", null), list = home.length ? buildPath(resolvePath(home), "companies.json") : null;
    // The server listens to the first of its companies.
    const CompanyContext context = list.length && exists(list) ? new CompanyContext(readRegistry(list).companies[0].home) : defaultCompany();
    const pid = hostIn(context);
    if (!pid)
    {
        writeln("No server is running here.");
        return 0;
    }
    askToStop(context, pid);
    const until = MonoTime.currTime + dur!"seconds"(seconds);
    while (processRuns(pid))
    {
        if (MonoTime.currTime >= until) throw new HeadcountError("The server (process " ~ pid.to!string ~ ") has not stopped within " ~ seconds.to!string ~ " seconds.");
        Thread.sleep(100.msecs);
    }
    writeln("The server (process ", pid, ") has stopped.");
    return 0;
}

// The name a company goes by: its registered one, else the product's.
private string nameOf(Company company)
{
    auto record = company.db.get("SELECT name FROM company WHERE singleton=1");
    return record.found ? record["name"].get!string : "Headcount";
}

int main(string[] args)
{
    int code;
    try code = run(args[1 .. $]);
    catch (HeadcountError e)
    {
        stderr.writeln(e.msg);
        auto refused = cast(CannotServe) e;
        code = refused is null ? 1 : refused.why;
    }
    if (args.length > 1 && args[1] == "serve")
    {
        import core.stdc.stdlib : _Exit;
        import std.stdio : stdout;

        // All a server holds has been put away by now, but threads may still wait on a vendor's client. The runtime
        // would free the memory they use while they run, so the process ends here, and they with it.
        try
        {
            stdout.flush();
            stderr.flush();
        }
        catch (Exception) {}
        _Exit(code);
    }
    return code;
}

private int run(string[] args)
{
    import headcount.web.signin : Grant, Registration, SignIn, SignInError;

    const command = args.length ? args[0] : "help";
    if (args.length) args = args[1 .. $];
    switch (command)
    {
    case "init":
        auto context = defaultCompany();
        auto db = new DB(context);
        db.close();
        writeln("Database ready at ", context.dbPath);
        return 0;
    case "auth-bootstrap":
        import std.string : chomp;

        import std.algorithm : canFind, countUntil, map;
        import std.array : array, split;

        const username = flag(args, "username"), email = flag(args, "email"), display = flag(args, "name"), handle = flag(args, "as"), authDb = flag(args, "auth-db");
        string[] named;
        while (args.canFind("--grant")) named ~= flag(args, "grant");
        if (!username.length || (!handle.length && !named.length) || args.length) throw new HeadcountError(USAGE);
        string serveHome;
        auto companies = served(serveHome);
        scope (exit) foreach (c; companies) c.company.close();
        Grant[] grants;
        string name;
        void grant(Company company, string who)
        {
            auto row = company.db.get("SELECT id,name FROM staff WHERE handle=? AND kind='human' AND status='active'", who);
            if (!row.found) throw new HeadcountError("Company " ~ company.db.context.id ~ " has no active local human @" ~ who ~ ".");
            grants ~= Grant(0, company.db.context.id, row["id"].get!long);
            if (!name.length) name = row["name"].get!string;
        }

        if (handle.length)
            foreach (c; companies) grant(c.company, handle);
        foreach (pair; named)
        {
            const parts = pair.split(":");
            const at = parts.length == 2 && parts[1].length ? companies.map!(c => c.company.db.context.id).array.countUntil(parts[0]) : -1;
            if (at < 0) throw new HeadcountError("Each grant must name a mounted company and an active local human.");
            grant(companies[at].company, parts[1]);
        }
        auto store = new SignIn(authPath(serveHome, authDb));
        scope (exit) store.close();
        if (store.hasUsers) throw new HeadcountError("The first Serve user already exists.");
        const password = stdin.readln().chomp;
        if (!password.length) throw new HeadcountError("A password must be supplied on standard input.");
        try store.createUser(Registration(username, email.length ? Nullable!string(email) : Nullable!string.init, display.length ? display : name, password),
            Nullable!(Grant[])(grants));
        catch (SignInError e) throw new HeadcountError(e.msg);
        writeln("Administrator created. Sign in at /login.");
        return 0;
    case "new-server":
        import std.path : buildPath, dirName;

        import headcount.config : ConfigError, loadConfig;
        import headcount.machine : machineId;
        import headcount.pairs : Pairs;

        string settingsFile;
        try loadConfig(flag(args, "config"), settingsFile);
        catch (ConfigError e) throw new HeadcountError(e.msg);
        const authDb = flag(args, "auth-db");
        if (args.length) throw new HeadcountError(USAGE);
        // Its companies are opened as a server would open them: that fails while one is running here.
        string serveHome;
        auto companies = served(serveHome);
        scope (exit) foreach (c; companies) c.company.close();
        auto store = new SignIn(authPath(serveHome, authDb));
        scope (exit) store.close();
        const made = store.installation(machineId(), true);
        // The pairs of the server this was are no pairs of this one's.
        new Pairs(buildPath(dirName(authPath(serveHome, authDb)), "pairs.db"), made.id).close();
        writeln("This is now a server of its own, with the ID ", made.id, ". Everyone signs in again and access tokens are made anew. The pairs its companies had with others are forgotten here: end them on the other side and make them again.");
        return 0;
    case "serve":
        import std.conv : to;
        import std.process : environment;
        import vibe.core.core : exitEventLoop, runEventLoop, setTaskStackSize;
        import headcount.web.api : companyRoutes, hostSharedFolders;
        import headcount.web.files : WebFiles;
        import headcount.company.peerchats : PeerLink;
        import headcount.pairs : Pairs, PairUser, Party;
        import headcount.web.server : exactOrigin, listen, Mount, Web;
        import headcount.web.signin : rememberLifetime;

        import std.stdio : stdout;
        import headcount.host : HostLoop, HostOptions;

        import headcount.config : ConfigError, loadConfig, truthy, wholeNumber;

        // A task's stack is taken from the system whole, and there is one for every request and event stream under way and
        // for every thread that wakes this one: the library's 16 MB each came to gigabytes. Nothing here goes deep, and what
        // is read from outside is held to a depth (`nestedWithin`).
        setTaskStackSize(2 << 20);
        const asGiven = args.dup;
        // The settings file first: what it sets is in place before anything reads a setting, and a flag given here wins over it.
        string[string] settings;
        string settingsFile;
        try settings = loadConfig(flag(args, "config"), settingsFile);
        catch (ConfigError e) throw new HeadcountError(e.msg);
        string either(string given, string key) => given.length ? given : settings.get(key, null);
        const port = either(flag(args, "port"), "port"), authDb = flag(args, "auth-db"), max = either(flag(args, "max"), "max_agents");
        const noHost = toggle(args, "no-host"), attached = toggle(args, "attached");
        bool paused = toggle(args, "paused");
        ushort listenOn, pagesOn;
        size_t most = HostOptions.init.maxConcurrent;
        long slowSql;
        // All are looked at before anything is started or changed, wherever they were set.
        try
        {
            paused = paused || truthy(settings.get("paused", ""), "paused");
            listenOn = cast(ushort) wholeNumber(port.length ? port : environment.get("PORT", "4780"), "port", 0, ushort.max);
            if (auto pages = settings.get("web_port", null)) pagesOn = cast(ushort) wholeNumber(pages, "web_port", 1, ushort.max);
            if (max.length) most = cast(size_t) wholeNumber(max, "max_agents", 1, 1000);
            if (auto slow = environment.get("HEADCOUNT_SLOW_SQL_MS", null)) slowSql = wholeNumber(slow, "slow_sql_ms", 1, int.max);
        }
        catch (ConfigError e) throw new HeadcountError((settingsFile.length ? settingsFile ~ ": " : "") ~ e.msg);
        auto webDir = flag(args, "web-dir");
        if (args.length) throw new HeadcountError(USAGE);
        if (settingsFile.length) writeln("Settings read from ", settingsFile);
        if (webDir is null) webDir = environment.get("HARNESS_WEB_DIR", null);
        // Asked to start again, the program starts itself anew once everything here has been put away.
        bool again;
        scope (exit) if (again && !attached)
        {
            import std.file : thisExePath;
            import headcount.process : Console, Piped, Proc, Start;

            Proc.start([thisExePath(), "serve"] ~ asGiven, Piped.none, Start(console: Console.detached));
        }
        string serveHome;
        auto companies = served(serveHome);
        scope (exit) foreach (c; companies) c.company.close();
        // The first is the server's own: it alone restarts the program, and a pause of all its agents holds the others' too.
        // Of a new server it is an empty one, whose place the first that is founded takes.
        auto company = companies[0].company;
        auto store = new SignIn(authPath(serveHome, authDb));
        scope (exit) store.close();
        Mount[] mounts;
        foreach (c; companies) mounts ~= Mount(c.company.db.context.id, c.name, c.company);
        auto pages = new WebFiles(webDir);
        if (pagesOn && !webDir.length) throw new HeadcountError("web_port needs a web client: set web_dir to its folder.");
        if (pagesOn && pagesOn == listenOn) throw new HeadcountError("web_port must be another port than the server's own.");
        auto web = new Web(store, mounts, pagesOn ? new WebFiles : pages, listenOn);
        {
            import std.algorithm : any;
            import std.string : strip;
            import std.uni : isControl;

            import headcount.machine : machineId;

            const installed = store.installation(machineId());
            if (installed.renewed) writeln("The sign-in database was made for another place, so this is a new server with a new ID. Everyone signs in again.");
            if (installed.late)
                writeln("This server now has an ID of its own. What was signed in before it had one could not be told from a copy's, so everyone signs in again, once, and access tokens are made anew.");
            web.serverId = installed.id;
            web.serverName = environment.get("HARNESS_SERVER_NAME", "").strip;
            if (web.serverName.length > 64 || web.serverName.any!(c => isControl(c))) throw new HeadcountError("A server name is at most 64 characters, on one line.");
        }
        web.routes = companyRoutes();
        web.remember = rememberLifetime(environment.get("HARNESS_REMEMBER_DAYS", "30"));
        // Diagnostics: HEADCOUNT_LOG_REQUESTS=1 reports each request's cost, HEADCOUNT_SLOW_SQL_MS=n each statement of n ms or more.
        web.logRequests = environment.get("HEADCOUNT_LOG_REQUESTS", "") == "1";
        if (slowSql) DB.slowMs = slowSql;
        if (auto origin = environment.get("HARNESS_PUBLIC_ORIGIN", null)) web.publicOrigin = exactOrigin(origin, "HARNESS_PUBLIC_ORIGIN");
        if (auto origins = environment.get("HARNESS_ALLOWED_ORIGINS", null))
        {
            import std.algorithm : map;
            import std.array : array, split;
            import std.string : strip;

            web.allowedOrigins = origins.split(",").map!(o => exactOrigin(o.strip, "HARNESS_ALLOWED_ORIGINS")).array;
        }
        if (pagesOn)
            foreach (name; ["127.0.0.1", "localhost"]) web.allowedOrigins ~= "http://" ~ name ~ ":" ~ pagesOn.to!string;
        // The port is taken before anything is changed or any agent is run: a server that cannot answer must not act on the
        // companies either. One started to take over from another that is stopping finds the port still held for a moment.
        typeof(listen(web)) listener;
        // Closed before the program starts itself anew, or the new one would be handed the old socket and could never bind its own.
        scope (exit) listener.stopListening();
        for (auto tries = 0;; tries++)
        {
            try
            {
                listener = listen(web);
                break;
            }
            catch (Exception e)
            {
                import core.thread : Thread;
                import core.time : msecs;

                // The program that started an attached one can choose another port, and is not kept waiting.
                if (tries == (attached ? 4 : 40)) throw new CannotServe(CannotServe.Because.portTaken, "Port " ~ web.port.to!string ~ " could not be listened on: another server is probably answering there. Stop it, or give another with --port.");
                Thread.sleep(500.msecs);
            }
        }
        // Given no port of its own it was handed a free one, by which it knows a request is meant for it.
        if (!web.port) web.port = listener.bindAddresses[0].port;
        // What the companies here have agreed with others, here or on other servers, is kept beside the sign-in database.
        Pairs pairs;
        scope (exit) if (pairs !is null) pairs.close();
        {
            import std.path : buildPath, dirName;
            import vibe.core.core : runTask;

            import headcount.forge.http : Network;

            pairs = new Pairs(buildPath(dirName(authPath(serveHome, authDb)), "pairs.db"), web.serverId);
            pairs.wire = new Network;
            pairs.address = web.publicOrigin.length ? web.publicOrigin : "http://127.0.0.1:" ~ web.port.to!string;
            pairs.party = (string uid) {
                foreach (c; companies)
                    if (c.company.uid == uid) return Party(web.serverId, uid, c.company.context.id, c.name);
                return Party.init;
            };
            // Another server may be slow or away: asking it keeps neither a company's host nor a request waiting.
            pairs.aside = (void delegate() work) {
                runTask(() nothrow {
                    try work();
                    catch (Exception) {}
                });
            };
            web.pairs = pairs;
            // Chats between companies go over their pairs.
            pairs.find = (string uid, string operation) {
                if (operation == "chat")
                    foreach (c; companies)
                        if (c.company.uid == uid) return cast(PairUser) c.company.peerChats;
                return cast(PairUser) null;
            };
            // The other end is the company that has that ID here now, and only if it holds the same chat: an ID alone may have changed hands.
            foreach (c; companies)
                (Company me) {
                    me.peerChats.bindLegacy((const PeerLink chat) {
                        foreach (m; mounts)
                            if (m.id == chat.peer_company && m.company !is me && m.company.uid.length
                                && m.company.peerChats.ends(chat.link, chat.peer_staff, chat.local_staff.value))
                                return Party(web.serverId, m.company.uid, m.id, m.name);
                        return Party.init;
                    });
                }(c.company);
        }
        typeof(listen(web)) pagesListener;
        scope (exit) pagesListener.stopListening();
        if (pagesOn)
        {
            import headcount.web.server : listenForPages;

            try pagesListener = listenForPages(pages, web.publicOrigin.length ? web.publicOrigin : "http://127.0.0.1:" ~ web.port.to!string, pagesOn);
            catch (Exception) throw new CannotServe(CannotServe.Because.portTaken, "Port " ~ pagesOn.to!string ~ " could not be listened on for the web client. Set web_port to another.");
        }
        web.startsPaused = paused;
        import core.time : seconds;
        import headcount.company.founding : Founding, unfounded;
        if (paused && !company.unfounded && company.sessions.hold().isNull)
            company.sessions.holdAll(StaffId(company.db.get("SELECT owner_id FROM company")["owner_id"].get!long), true);
        import headcount.forge.tokens : TokenStore;
        import std.path : buildPath, dirName;

        // Forge tokens are kept beside the sign-in database, never in a company's own.
        auto tokens = new TokenStore(environment.get("HARNESS_FORGE_TOKEN_STORE", buildPath(dirName(authPath(serveHome, authDb)), "github-credentials")));
        // What the server gives each company it answers for.
        void furnish(Company one)
        {
            // The folders the server's operator shares are for the server's own company; the others have only what they grant themselves.
            if (one is company) one.workdirs.shared_ = hostSharedFolders();
            // A listing of a client's sessions that fails says where it stopped.
            one.imports.log = (string line) {
                try stderr.writeln(line);
                catch (Exception) {}
            };
            one.forgeAccounts.tokens = tokens;
            bool[string] live;
            foreach (row; one.db.all("SELECT credential_ref FROM forge_accounts WHERE credential_ref IS NOT NULL")) live[row["credential_ref"].get!string] = true;
            tokens.reconcile(one.db.context.id, live);
            one.pairs = pairs;
        }

        foreach (c; companies) furnish(c.company);
        if (attached)
        {
            import headcount.about : VERSION;
            import headcount.forge.http : Network;
            import headcount.service.supervisor : ROOT_VARIABLE;
            import headcount.service.update : Updates;

            // Run by the service of an installation, it can fetch the version that takes its place. What it starts has no part in that.
            if (const root = environment.get(ROOT_VARIABLE, null))
            {
                environment.remove(ROOT_VARIABLE);
                web.updates = new Updates(root, VERSION, new Network);
            }
        }
        // A host runs a company's agents. Without them the server only answers.
        HostLoop[] hosts;
        void delegate(Company) employ; // starts one for a company; null when the server only answers
        if (!noHost)
        {
            import headcount.host.dispatch : Room;
            import headcount.host.drive : drive;
            import headcount.host.signins : SignIns;
            import headcount.tools : allTools;
            import headcount.tools.mcp : McpServer;

            void say(string line) nothrow
            {
                try
                {
                    writeln(line);
                    stdout.flush();
                }
                catch (Exception) {}
            }

            // A client that runs console programs of its own is given this console, so that none of them opens a window.
            {
                import headcount.agent.client : keepHiddenConsole;

                keepHiddenConsole();
            }
            // All the companies' turns run in one room, so that --max is the most the machine runs.
            auto room = new Room(most);
            // Companies that run on the same sign-in share what each learns of its usage and its limits.
            auto signIns = new SignIns((string line) => say(line));
            // Each call has its own `one`, which what it makes goes on using.
            HostLoop hostOf(Company one)
            {
                const id = one.db.context.id;
                HostOptions options = {tools: new McpServer(allTools()), room: room, signIns: signIns};
                if (one is company)
                {
                    options.log = (string line) => say(line);
                    options.restart = {
                        again = true;
                        exitEventLoop();
                    };
                    options.halt = {
                        import headcount.service.supervisor : ASKED_TO_STOP;

                        say(ASKED_TO_STOP);
                        exitEventLoop();
                    };
                }
                else
                {
                    options.log = (string line) => say("[" ~ id ~ "] " ~ line);
                    options.serveCompany = company.db.context.id;
                    options.held = () => !company.sessions.hold().isNull;
                }
                return new HostLoop(one, options);
            }

            employ = (Company one) {
                import headcount.company.presence : Presence;

                one.presence.places = () => Presence.Places(room.busy, room.max);
                auto host = hostOf(one);
                // A company that cannot start is left unscheduled; the server and the others carry on.
                try drive(host, &say);
                catch (Exception e)
                {
                    if (one is company) throw cast(HeadcountError) e is null ? new HeadcountError(e.msg) : e;
                    say("[host] " ~ one.db.context.id ~ " is not scheduled: " ~ e.msg);
                    return;
                }
                hosts ~= host;
            };
            foreach (c; companies) employ(c.company);
            // New versions are looked for, and restarted into, as the administrators chose.
            if (web.updates !is null)
            {
                import core.time : minutes;
                import std.datetime.systime : Clock;
                import std.datetime.timezone : UTC;
                import vibe.core.core : setTimer;

                string wrong;
                setTimer(1.minutes, () nothrow {
                    try
                    {
                        const next = web.updates.pass(Clock.currTime(UTC()), room.busy != 0);
                        wrong = null;
                        if (!next.length || again) return;
                        say("[update] restarting into version " ~ next);
                        again = true;
                        exitEventLoop();
                    }
                    catch (Exception e)
                    {
                        if (e.msg != wrong) say("[update] " ~ e.msg);
                        wrong = e.msg;
                    }
                }, true);
            }
            // A request that waits for the host sleeps as a task, and the host goes on.
            import core.time : Duration;

            web.pause = (Duration d) {
                import vibe.core.core : sleep;

                sleep(d);
            };
        }
        scope (exit)
        {
            import core.time : MonoTime, seconds;
            import std.algorithm : max;

            // Agents are asked to pause first, and most do at once; what still runs after that is stopped.
            HostLoop.quiet(hosts, 20.seconds);
            const until = MonoTime.currTime + 30.seconds;
            foreach (host; hosts) host.stop(max(1.seconds, until - MonoTime.currTime));
        }
        if (attached)
        {
            import headcount.host.attached : whenLetGo;

            whenLetGo(() nothrow { exitEventLoop(); });
        }
        web.founds = (const Founding given) {
            import headcount.company.context : companyRootKey;
            import headcount.company.founding : establish, vacate;
            import headcount.company.registry : addCompany, Opened;

            if (company.unfounded)
            {
                // One that was given a home by name is founded there.
                if (companyRootKey(company.context.home) != companyRootKey(buildPath(serveHome, "company")))
                {
                    const founder = company.establish(given);
                    companies[0] = Opened(company, nameOf(company), founder);
                    return companies[0];
                }
                auto first = addCompany(serveHome, null, given);
                // The empty one made way. It has had no agents, so that its host has nothing to wait for.
                foreach (host; hosts) host.stop(0.seconds);
                hosts = null;
                const left = company.context.home;
                try if (!company.vacate) stderr.writeln("[serve] ", left, " is no longer used. Not everything in it is known to be the server's own, so it stays.");
                catch (Exception e) stderr.writeln("[serve] ", left, " is no longer used, but could not be removed: ", e.msg);
                company = first.company;
                companies = [first];
            }
            else companies ~= addCompany(serveHome, companies, given);
            auto made = companies[$ - 1];
            furnish(made.company);
            // It is founded and listed by now: one whose agents cannot start yet has them when the server starts again.
            try if (employ !is null) employ(made.company);
            catch (Exception e) stderr.writeln("[host] ", made.company.context.id, " is not scheduled: ", e.msg);
            return made;
        };
        {
            import headcount.company.registry : noRoom;

            web.noRoom = noRoom(serveHome, companies);
        }
        web.settings = [["Server ID", web.serverId], ["Server name", web.serverName.length ? web.serverName : "none"],
            ["Serve home", serveHome], ["Loopback port", web.port.to!string], ["Concurrent turns", most.to!string],
            ["Settings file", settingsFile.length ? settingsFile : "none"], ["Web client", webDir.length ? webDir : "none"]];
        import headcount.service.supervisor : ANSWERING;

        writeln(ANSWERING, "http://127.0.0.1:", web.port, web.publicly || pagesOn ? (web.publicly ? " (for " ~ web.publicOrigin ~ ", and only who signs in" : " (without pages")
            ~ (pagesOn ? "; the web client is at http://127.0.0.1:" ~ pagesOn.to!string : "") ~ ")" : webDir is null ? " (API only: no web client directory given)" : "");
        stdout.flush();
        {
            import headcount.host.attached : START_AGAIN;

            const left = runEventLoop();
            return again && attached ? START_AGAIN : left;
        }
    case "service":
        import headcount.service : runService;

        const log = flag(args, "log");
        return runService(args, log);
    case "backup":
        import std.file : exists;
        import std.path : buildPath;
        import headcount.config : ConfigError, loadConfig;
        import headcount.service.update : COPIED, copyAside;

        // What else a server is started with has no bearing on where its databases are.
        string settingsFile, home;
        try loadConfig(flag(args, "config"), settingsFile);
        catch (ConfigError e) throw new HeadcountError(e.msg);
        const before = flag(args, "before");
        auto databases = databasesOf(flag(args, "auth-db"), home);
        foreach (name; databases.keys)
            if (!databases[name].exists) databases.remove(name);
        writeln(COPIED, copyAside(databases, buildPath(home, "update-backups"), before.length ? before : "now"));
        return 0;
    case "restore":
        import std.path : dirName;
        import headcount.company.context : CompanyContext;
        import headcount.company.host : hostIn;
        import headcount.service.update : placesOf, putBack;

        if (!args.length) throw new HeadcountError(USAGE);
        const from = args[0];
        // One made since then is not among them, and stays.
        foreach (name, path; placesOf(from))
            if (const pid = hostIn(new CompanyContext(path.dirName, name))) throw new HeadcountError("The server is running (process " ~ pid.to!string ~ "). Stop it first.");
        putBack(from);
        writeln("The databases are again as they were copied to ", from);
        return 0;
    case "update":
        import headcount.service : updateHere;

        const sum = flag(args, "sha256"), back = toggle(args, "back");
        if (args.length != (back ? 0 : 1)) throw new HeadcountError(USAGE);
        writeln("Version ", updateHere(back ? null : args[0], sum), " is in place. Restart the service to run it.");
        return 0;
    case "settle":
        import std.process : environment;
        import headcount.company.context : resolvePath;
        import headcount.company.moving : settleAll;
        import headcount.config : ConfigError, loadConfig;

        string settingsFile;
        try loadConfig(flag(args, "config"), settingsFile);
        catch (ConfigError e) throw new HeadcountError(e.msg);
        const serveHome = environment.get("HARNESS_SERVE_HOME", null);
        if (args.length || !serveHome.length) throw new HeadcountError(args.length ? USAGE : "Set serve_home to the folder that was copied here.");
        foreach (m; settleAll(resolvePath(serveHome)))
        {
            if (!m.from.length)
            {
                writeln(m.id, " lives here already.");
                continue;
            }
            writeln(m.id, " now lives in ", m.to, ", and no longer in ", m.from, ". Sessions: ", m.sessions, ". Worktrees: ", m.worktrees, ".");
            foreach (folder; m.dropped) writeln("  no longer granted, as it is not here: ", folder);
        }
        return 0;
    case "stop":
        import std.conv : to;
        import headcount.config : ConfigError, loadConfig;

        string settingsFile;
        try loadConfig(flag(args, "config"), settingsFile);
        catch (ConfigError e) throw new HeadcountError(e.msg);
        const within = flag(args, "within");
        if (args.length) throw new HeadcountError(USAGE);
        return stopServer(within.length ? within.to!long : 60);
    case "mcp":
        import std.process : environment;
        import headcount.tools : allTools;
        import headcount.tools.mcp : McpServer;
        import headcount.tools.stdio : identify, serveStdio;

        // Standard output is the protocol's here: nothing else may be written to it.
        const handle = flag(args, "as");
        if (args.length) throw new HeadcountError(USAGE);
        auto company = new Company(new DB(defaultCompany()));
        scope (exit) company.db.close();
        Nullable!StaffId person;
        if (handle.length)
        {
            const named = company.org.staff(handle);
            if (named.kind != StaffKind.human || named.status != StaffStatus.active) throw new HeadcountError("There is no active human @" ~ handle ~ " in this company.");
            person = named.id;
        }
        serveStdio(new McpServer(allTools()), identify(company, environment.toAA, person));
        return 0;
    case "version", "--version":
        import headcount.about : about;

        writeln(about());
        return 0;
    case "help", "--help", "-h":
        writeln(USAGE);
        return 0;
    default:
        stderr.writeln("Unknown command: ", command);
        return 2;
    }
}

/// Command-line entry point.
module app;

import std.stdio : stderr, stdin, writeln;
import std.typecons : Nullable;

import headcount.company : Company;
import headcount.company.context : defaultCompany;
import headcount.company.types : HeadcountError, StaffKind, StaffStatus;
import headcount.db : DB, found;

enum USAGE = "usage: headcount <command>

  init                      create or migrate the company database (HARNESS_HOME)
  auth-bootstrap --username <name> [--email <address>] [--name <display>] --as <handle>
                            create the server's first administrator, acting as that person; the password is read from standard input
  serve [--port 4780] [--web-dir <directory>] [--auth-db <file>]
                            answer the web API, and the web client when a directory is given";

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

private string authPath(Company company, string explicit)
{
    import std.path : absolutePath, buildPath;
    import std.process : environment;

    return absolutePath(explicit.length ? explicit : environment.get("HARNESS_AUTH_DB", buildPath(company.db.context.home, "auth.db")));
}

// The name a company goes by: its registered one, else the product's.
private string nameOf(Company company)
{
    auto record = company.db.get("SELECT name FROM company WHERE singleton=1");
    return record.found ? record["name"].get!string : "Headcount";
}

int main(string[] args)
{
    try return run(args[1 .. $]);
    catch (HeadcountError e)
    {
        stderr.writeln(e.msg);
        return 1;
    }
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

        const username = flag(args, "username"), email = flag(args, "email"), display = flag(args, "name"), handle = flag(args, "as"), authDb = flag(args, "auth-db");
        if (!username.length || !handle.length || args.length) throw new HeadcountError(USAGE);
        auto company = new Company(new DB(defaultCompany()));
        scope (exit) company.db.close();
        const person = company.org.staff(handle);
        if (person.kind != StaffKind.human || person.status != StaffStatus.active) throw new HeadcountError("There is no active human @" ~ handle ~ " in this company.");
        auto store = new SignIn(authPath(company, authDb));
        scope (exit) store.close();
        if (store.hasUsers) throw new HeadcountError("The first Serve user already exists.");
        const password = stdin.readln().chomp;
        if (!password.length) throw new HeadcountError("A password must be supplied on standard input.");
        try store.createUser(Registration(username, email.length ? Nullable!string(email) : Nullable!string.init, display.length ? display : person.name, password),
            Nullable!(Grant[])([Grant(0, company.db.context.id, person.id.value)]));
        catch (SignInError e) throw new HeadcountError(e.msg);
        writeln("Administrator created. Sign in at /login.");
        return 0;
    case "serve":
        import std.conv : to;
        import std.process : environment;
        import vibe.core.core : runEventLoop;
        import headcount.web.api : companyRoutes;
        import headcount.web.files : WebFiles;
        import headcount.web.server : exactOrigin, listen, Mount, Web;
        import headcount.web.signin : rememberLifetime;

        const port = flag(args, "port"), authDb = flag(args, "auth-db");
        auto webDir = flag(args, "web-dir");
        if (args.length) throw new HeadcountError(USAGE);
        if (webDir is null) webDir = environment.get("HARNESS_WEB_DIR", null);
        auto company = new Company(new DB(defaultCompany()));
        scope (exit) company.db.close();
        auto store = new SignIn(authPath(company, authDb));
        scope (exit) store.close();
        auto web = new Web(store, [Mount(company.db.context.id, nameOf(company), company)], new WebFiles(webDir),
            (port.length ? port : environment.get("PORT", "4780")).to!ushort);
        web.routes = companyRoutes();
        web.remember = rememberLifetime(environment.get("HARNESS_REMEMBER_DAYS", "30"));
        // Diagnostics: HEADCOUNT_LOG_REQUESTS=1 reports each request's cost, HEADCOUNT_SLOW_SQL_MS=n each statement of n ms or more.
        web.logRequests = environment.get("HEADCOUNT_LOG_REQUESTS", "") == "1";
        if (auto slow = environment.get("HEADCOUNT_SLOW_SQL_MS", null)) DB.slowMs = slow.to!long;
        if (auto origin = environment.get("HARNESS_PUBLIC_ORIGIN", null)) web.publicOrigin = exactOrigin(origin, "HARNESS_PUBLIC_ORIGIN");
        if (auto origins = environment.get("HARNESS_ALLOWED_ORIGINS", null))
        {
            import std.algorithm : map;
            import std.array : array, split;
            import std.string : strip;

            web.allowedOrigins = origins.split(",").map!(o => exactOrigin(o.strip, "HARNESS_ALLOWED_ORIGINS")).array;
        }
        listen(web);
        writeln("Headcount is answering at http://127.0.0.1:", web.port, webDir is null ? " (API only: no web client directory given)" : "");
        import std.stdio : stdout;

        stdout.flush();
        return runEventLoop();
    case "help", "--help", "-h":
        writeln(USAGE);
        return 0;
    default:
        stderr.writeln("Unknown command: ", command);
        return 2;
    }
}

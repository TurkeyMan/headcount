/**
 * The companies one server answers for.
 *
 * A server that runs more than one company is told of them by `companies.json` in its own home: each
 * company's ID, the folder it lives in, and the person there who operates it. Nothing in a request can add to
 * that list. Before any of them is served, every folder must be a company's own and none inside another, and
 * every database must say it is the company the list names.
 */
module headcount.company.registry;

import std.algorithm : all, any, canFind, startsWith;
import std.file : exists, isDir, isFile, readText;
import std.path : buildPath, dirSeparator, isAbsolute;
import std.regex : ctRegex, matchFirst;
import std.string : strip;

import vibe.data.json : Json, parseJsonString;

import headcount.company : Company;
import headcount.company.context : CompanyContext, companyRootKey, realPath, resolvePath;
import headcount.company.types;
import headcount.db : DB, found;

/// A company as the list names it.
struct Registered
{
    string id, home, operator;
}

/// The list, and the revision its writer gave it.
struct Registry
{
    string revision;
    Registered[] companies;
}

/// A company of the list, opened.
struct Opened
{
    Company company;
    string name;
    StaffId operator;
}

private bool isId(string s) => !s.matchFirst(ctRegex!`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`).empty;
private bool isHandle(string s) => !s.matchFirst(ctRegex!`^[a-z0-9][a-z0-9_-]*$`).empty;

private bool within(string parent, string child) => child == parent || child.startsWith(parent[$ - 1] == dirSeparator[0] ? parent : parent ~ dirSeparator);

/// The list a text holds. Its folders are taken as written: `settled` looks at them.
Registry parseRegistry(string text)
{
    enum WRONG = "The company registry is not one this server reads: it needs version 2, a revision, and for each company an id, a home and an operator.";
    Json j;
    try j = parseJsonString(text);
    catch (Exception) fail("The company registry is not valid JSON.");
    static bool only(Json o, const string[] keys...)
    {
        if (o.type != Json.Type.object) return false;
        foreach (string key, value; o.byKeyValue)
            if (!keys.canFind(key)) return false;
        return true;
    }

    static string str(Json v) => v.type == Json.Type.string ? v.get!string : null;
    if (!only(j, "version", "revision", "companies") || j["version"].type != Json.Type.int_ || j["version"].get!long != 2 || !isId(str(j["revision"]))
        || j["companies"].type != Json.Type.array || !j["companies"].length) fail(WRONG);
    auto r = Registry(str(j["revision"]));
    foreach (c; j["companies"])
    {
        if (!only(c, "id", "home", "operator") || !isId(str(c["id"])) || !str(c["home"]).length || !isHandle(str(c["operator"]))) fail(WRONG);
        if (r.companies.any!(o => o.id == str(c["id"]))) fail("The company registry names " ~ str(c["id"]) ~ " twice.");
        r.companies ~= Registered(str(c["id"]), str(c["home"]), str(c["operator"]));
    }
    return r;
}

/// The list with every folder as it really is on disk. Refuses a folder that is not a company's own.
Registry settled(const Registry given)
{
    auto r = Registry(given.revision);
    string[] keys;
    foreach (c; given.companies)
    {
        if (!isAbsolute(c.home) || !c.home.exists || !c.home.isDir) fail("Company " ~ c.id ~ ": its home must be an existing absolute directory.");
        const canonical = realPath(c.home);
        // A folder reached through a link could be another company's under a different name.
        if (companyRootKey(canonical) != companyRootKey(resolvePath(c.home))) fail("Company " ~ c.id ~ ": its home must be given as the directory really is, not through a link.");
        const key = companyRootKey(canonical);
        if (keys.any!(o => within(o, key) || within(key, o))) fail("Company " ~ c.id ~ ": its home overlaps another company's.");
        const file = buildPath(canonical, "harness.db");
        if (!file.exists || !file.isFile) fail("Company " ~ c.id ~ ": there is no company database in its home.");
        keys ~= key;
        r.companies ~= Registered(c.id, canonical, c.operator);
    }
    return r;
}

/// Read a server's list from its file.
Registry readRegistry(string path)
{
    string text;
    try text = readText(path);
    catch (Exception) fail("The company registry " ~ path ~ " cannot be read.");
    return settled(parseRegistry(text));
}

// What a company's database says it is must be what the list says of it.
private string nameIn(Company company, const Registered c)
{
    auto record = company.db.get("SELECT id,name,home FROM company WHERE singleton=1");
    if (!record.found) fail("Company " ~ c.id ~ " has no company record; register it first");
    if (record["id"].get!string != c.id) fail("Company " ~ c.id ~ " record names a different company");
    if (companyRootKey(record["home"].get!string) != companyRootKey(c.home)) fail("Company " ~ c.id ~ " record names a different home");
    const name = record["name"].get!string;
    if (!name.strip.length) fail("Company " ~ c.id ~ " record has no name");
    return name;
}

private StaffId operatorIn(Company company, const Registered c)
{
    auto row = company.db.get("SELECT id FROM staff WHERE handle=? AND kind='human' AND status='active'", c.operator);
    if (!row.found) fail("Company " ~ c.id ~ " has no active local human @" ~ c.operator);
    return StaffId(row["id"].get!long);
}

/**
 * Open every company of a list, in its order. Each knows the others' folders, which none of its people may be
 * granted. One that cannot be opened as the list names it stops them all, and what was opened is closed.
 */
Opened[] openAll(const Registry r)
{
    Opened[] opened;
    scope (failure) foreach (o; opened) o.company.close();
    foreach (c; r.companies)
    {
        auto company = new Company(new DB(new CompanyContext(c.home, c.id)));
        opened ~= Opened(company);
        opened[$ - 1].name = nameIn(company, c);
        opened[$ - 1].operator = operatorIn(company, c);
    }
    foreach (o; opened)
        foreach (other; opened)
            if (other.company !is o.company) o.company.workdirs.peerHomes ~= other.company.context.home;
    // One company's records in two homes would be one company to every other server.
    foreach (i, o; opened)
        foreach (j, other; opened[0 .. i])
            if (other.company.uid == o.company.uid)
                fail("Companies " ~ r.companies[j].id ~ " and " ~ r.companies[i].id ~ " hold the records of one company: one is a copy of the other.");
    return opened;
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : mkdirRecurse, rmdirRecurse, tempDir, write;

    import headcount.company.org : Hire;
    import headcount.db : now;

    const root = buildPath(realPath(tempDir), "headcount-registry-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    const acme = buildPath(root, "acme"), bolt = buildPath(root, "bolt");
    foreach (home; [acme, bolt]) mkdirRecurse(home);
    static string listOf(string[3][] companies...)
    {
        Json[] list;
        foreach (c; companies) list ~= Json(["id": Json(c[0]), "home": Json(c[1]), "operator": Json(c[2])]);
        return Json(["version": Json(2), "revision": Json("r1"), "companies": Json(list)]).toString;
    }

    // Only a list this server reads is taken, and no company twice.
    assert(collectExceptionMsg(parseRegistry("{")) == "The company registry is not valid JSON.");
    assert(collectExceptionMsg(parseRegistry(`{"version":1,"revision":"r","companies":[]}`)).startsWith("The company registry is not one this server reads"));
    assert(collectExceptionMsg(parseRegistry(listOf(["acme", acme, "Manu"]))).startsWith("The company registry is not one this server reads"));
    assert(collectExceptionMsg(parseRegistry(listOf(["acme", acme, "manu"], ["acme", bolt, "manu"]))) == "The company registry names acme twice.");
    const both = parseRegistry(listOf(["acme", acme, "manu"], ["bolt", bolt, "manu"]));
    assert(both.revision == "r1" && both.companies.length == 2 && both.companies[1] == Registered("bolt", bolt, "manu"));

    // A folder must be there, hold a database, and lie inside no other company's.
    assert(collectExceptionMsg(settled(parseRegistry(listOf(["gone", buildPath(root, "gone"), "manu"])))) == "Company gone: its home must be an existing absolute directory.");
    assert(collectExceptionMsg(settled(both)) == "Company acme: there is no company database in its home.");
    void make(string home, string id, string recorded, string person)
    {
        auto company = new Company(new DB(new CompanyContext(home, id)));
        scope (exit) company.close();
        const owner = company.org.hire(Hire(handle: person, kind: StaffKind.human)).id;
        if (recorded.length) company.db.run("INSERT INTO company (singleton,id,name,home,owner_id) VALUES (1,?,?,?,?)", recorded, "The " ~ recorded, home, owner);
    }

    make(acme, "acme", "acme", "manu");
    make(bolt, "bolt", null, "manu");
    const inner = buildPath(acme, "inner");
    mkdirRecurse(inner);
    write(buildPath(inner, "harness.db"), "");
    assert(collectExceptionMsg(settled(parseRegistry(listOf(["acme", acme, "manu"], ["inner", inner, "manu"])))) == "Company inner: its home overlaps another company's.");

    // Each database must say it is the company named, and have its operator.
    const list = settled(both);
    assert(collectExceptionMsg(openAll(list)) == "Company bolt has no company record; register it first");
    void record(string sql)
    {
        auto db = new DB(new CompanyContext(bolt, "bolt"));
        scope (exit) db.close();
        db.run(sql);
    }

    record("INSERT INTO company (singleton,id,name,home,owner_id) SELECT 1,'other','Bolt','" ~ bolt ~ "',id FROM staff");
    assert(collectExceptionMsg(openAll(list)) == "Company bolt record names a different company");
    record("UPDATE company SET id='bolt'");
    assert(collectExceptionMsg(openAll(settled(parseRegistry(listOf(["acme", acme, "manu"], ["bolt", bolt, "ada"]))))) == "Company bolt has no active local human @ada");
    // Each is known for good by something of its own, and a copy of one's records is not taken for another company.
    record("UPDATE company SET uid='one'");
    {
        auto first = new DB(new CompanyContext(acme, "acme"));
        scope (exit) first.close();
        first.run("UPDATE company SET uid='one'");
    }
    assert(collectExceptionMsg(openAll(list)) == "Companies acme and bolt hold the records of one company: one is a copy of the other.");
    record("UPDATE company SET uid=NULL");
    auto opened = openAll(list);
    scope (exit) foreach (o; opened) o.company.close();
    assert(opened[0].company.uid == "one" && opened[1].company.uid.length == 36 && opened[1].company.uid == opened[1].company.uid);
    assert(opened.length == 2 && opened[0].name == "The acme" && opened[1].company.context.id == "bolt" && opened[1].operator.value > 0);
    assert(opened[0].company.workdirs.peerHomes == [opened[1].company.context.home] && opened[0].company.workdirs.refused(buildPath(bolt, "homes")));
}

/**
 * Keep a server's home from being changed under it: until this process ends no tool can rename a company there. Such a
 * tool takes the same file for itself alone, and leaves a journal in the home until it is done. Throws when one is at
 * work, or did not finish.
 */
void holdHome(string home)
{
    import std.file : exists, mkdirRecurse;
    import std.path : buildPath;
    import d2sqlite3 : Database;

    // Held for as long as the process runs, by whatever opened each home.
    __gshared Database[string] gates;
    mkdirRecurse(home);
    auto gate = Database(buildPath(home, "serve-start.lock"));
    try
    {
        // A transaction takes its lock with its first read.
        gate.run("PRAGMA busy_timeout=5000");
        gate.run("BEGIN");
        gate.execute("SELECT count(*) FROM sqlite_schema").oneValue!long;
    }
    catch (Exception)
    {
        gate.close();
        throw new HeadcountError("A company ID migration is running in " ~ home ~ ". Start Serve once it finishes.");
    }
    if (exists(buildPath(home, "company-id-migration.json")))
    {
        gate.close();
        throw new HeadcountError("A company ID migration in " ~ home ~ " is unfinished. Complete it or roll it back before starting Serve.");
    }
    synchronized
    {
        if (auto old = home in gates) old.close();
        gates[home] = gate;
    }
}

unittest
{
    import std.exception : assertThrown, collectExceptionMsg;
    import std.algorithm : canFind;
    import std.file : mkdirRecurse, remove, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import std.uuid : randomUUID;
    import d2sqlite3 : Database;

    // While a server has its home, a tool that wants it alone is refused, and the other way about.
    const home = buildPath(tempDir, "hc-home-" ~ randomUUID().toString), other = buildPath(home, "other");
    mkdirRecurse(other);
    holdHome(home);
    holdHome(home);
    auto tool = Database(buildPath(home, "serve-start.lock"));
    assertThrown(tool.run("BEGIN EXCLUSIVE"));
    tool.close();

    write(buildPath(other, "company-id-migration.json"), "{}");
    assert(collectExceptionMsg(holdHome(other)).canFind("is unfinished"));
    // Refused, it leaves the home to the tool.
    auto free = Database(buildPath(other, "serve-start.lock"));
    free.run("BEGIN EXCLUSIVE");
    free.close();
}

/// Founding a company: what turns an empty home into a company with a name and somebody to run it.
module headcount.company.founding;

import std.string : strip;
import std.typecons : Nullable;

import headcount.company : Company;
import headcount.company.org : Hire;
import headcount.company.roles : DefineRole;
import headcount.company.types : fail, HeadcountError, jsLength, slugify, StaffId, StaffKind;
import headcount.db : found;

/// A company to be, and the first person in it.
struct Founding
{
    string company; /// its name
    string handle, name; /// the founder's
    bool setsUp; /// it is the first of a new server, and not finished until its founder can sign in
}

// What the server notes in a company's database about how it came to be.
private enum Note : string
{
    unfinished = "setup.unfinished", /// founded by a server's setup that has not finished; the value is the company's id
    placeholder = "setup.placeholder", /// the server made this empty one, to have something to answer for until its first is founded
}

private void put(Company company, Note note, string value)
{
    company.db.run("INSERT OR REPLACE INTO company_settings (key,value,updated_at) VALUES (?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))", note, value);
}

/// Note that the server has just made this empty company itself, as the one it answers for until its first is founded.
void isPlaceholder(Company company)
{
    company.put(Note.placeholder, "1");
}

/// Whether nobody has ever been here: only such a home can be founded.
bool unfounded(Company company)
{
    return !company.db.get("SELECT 1 FROM staff UNION ALL SELECT 1 FROM company").found;
}

/**
 * The founder of a company whose server was stopped in the middle of its setup, before they could sign in. Null for
 * any other: that nobody else is there says nothing by itself, only what the setup noted when it founded this very one.
 */
Nullable!StaffId unfinished(Company company)
{
    auto row = company.db.get("SELECT s.id FROM company_settings k JOIN company c ON c.id=k.value JOIN staff s ON s.id=c.owner_id WHERE k.key=? "
        ~ "AND s.kind='human' AND s.status='active' AND (SELECT COUNT(*) FROM staff)=1 AND NOT EXISTS (SELECT 1 FROM sessions)", Note.unfinished);
    return row.found ? Nullable!StaffId(StaffId(row["id"].get!long)) : Nullable!StaffId.init;
}

/// The founder can sign in: from now on nobody else can finish the setup.
void finished(Company company)
{
    company.db.run("DELETE FROM company_settings WHERE key=?", Note.unfinished);
}

/// Finish a founding that was cut short before its founder could sign in: both get the names given now, and keep the id and the handle they had.
StaffId resume(Company company, const Founding given)
{
    const name = nameOf(given);
    return company.db.tx({
        const founder = company.unfinished;
        if (founder.isNull) throw new HeadcountError("This company is already founded.");
        company.db.run("UPDATE company SET name=? WHERE singleton=1", name);
        company.db.run("UPDATE staff SET name=? WHERE id=?", given.name.strip, founder.get);
        return founder.get;
    });
}

/**
 * Close a company that was never founded, once another took its place, and remove what the server made in its
 * folder. Anything else there stays, and the folder with it; the answer is then false. A database that the server
 * did not note as its own placeholder is somebody's, however empty it looks, and nothing is removed beside it.
 */
bool vacate(Company company)
{
    import std.file : exists, FileException, remove, rmdir;

    if (!company.unfounded) throw new HeadcountError("This company is already founded.");
    const context = company.context;
    const ours = company.db.get("SELECT 1 FROM company_settings WHERE key=?", Note.placeholder).found;
    company.close();
    if (!ours) return false;
    foreach (made; [context.dbPath, context.dbPath ~ "-wal", context.dbPath ~ "-shm", context.hostAlivePath, context.hostRestartPath])
        if (made.exists) remove(made);
    try rmdir(context.home);
    catch (FileException) return false;
    return true;
}

// The name a company is to have.
private string nameOf(const Founding given)
{
    import std.algorithm : any;
    import std.uni : isControl;

    const name = given.company.strip;
    if (!name.length || name.jsLength > 200 || name.any!(c => isControl(c))) fail("A company name is 1 to 200 characters, on one line.");
    return name;
}

/// The id a company of this name gets. A name with no letter an id can hold still needs one.
string idFor(string name)
{
    const slug = slugify(name.strip);
    return slug == "untitled" ? "company" : slug;
}

/**
 * Found a company in an empty home and return its founder, seated as the director. The company's id is made from
 * its name unless one is given, and is its own from then on. A founding that is refused leaves the home as empty
 * as it was.
 */
StaffId establish(Company company, const Founding given, string id = null)
{
    const name = nameOf(given);
    if (!id.length) id = idFor(name);
    const founder = company.db.tx({
        if (!company.unfounded) throw new HeadcountError("This company is already founded.");
        company.roles.define(DefineRole(slug: "director", title: Nullable!string("Director"),
            description: Nullable!string("Runs the company: decides its direction, its people and its budgets."), can_manage: Nullable!bool(true)));
        const person = company.org.hire(Hire(handle: given.handle, name: given.name, kind: StaffKind.human, position: "director")).id;
        company.db.run("INSERT INTO company (singleton,id,name,home,owner_id) VALUES (1,?,?,?,?)", id, name, company.context.home, person);
        if (given.setsUp) company.put(Note.unfinished, id);
        return person;
    });
    company.context.settle(id);
    return founder;
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir;
    import std.path : buildPath;
    import std.process : thisProcessID;
    import std.conv : to;

    import headcount.company.context : CompanyContext, realPath;
    import headcount.db : DB;

    const root = buildPath(realPath(tempDir), "headcount-founding-test-" ~ thisProcessID.to!string);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    mkdirRecurse(root);
    const home = buildPath(root, "home");
    {
        auto company = new Company(new DB(new CompanyContext(home)));
        scope (exit) company.close();
        const before = company.context.id;
        assert(company.unfounded);

        // What is refused changes nothing, so it can be asked again.
        assert(collectExceptionMsg(company.establish(Founding(" ", "ada", "Ada"))) == "A company name is 1 to 200 characters, on one line.");
        assert(collectExceptionMsg(company.establish(Founding("Acme Ltd", "ada.l", "Ada"))) == "Handle must be lowercase letters, digits, - or _");
        assert(company.unfounded && company.context.id == before && !company.db.get("SELECT 1 FROM positions").found);

        const ada = company.org.staff(company.establish(Founding(" Acme Ltd ", "ada", "Ada Lovelace")));
        assert(ada.handle == "ada" && ada.name == "Ada Lovelace" && company.org.canManage(ada) && company.org.canManageCodexSandbox(ada));
        assert(company.context.id == "acme-ltd" && company.db.get("SELECT name FROM company")["name"] == "Acme Ltd");
        assert(collectExceptionMsg(company.establish(Founding("Bolt", "bob", "Bob"))) == "This company is already founded.");

        // That its founder is alone there does not make it one whose setup was cut short.
        assert(company.unfinished.isNull && collectExceptionMsg(company.resume(Founding("Acme", "adam", "Adam"))) == "This company is already founded.");
        assert(collectExceptionMsg(company.vacate) == "This company is already founded.");
    }
    {
        auto company = new Company(new DB(new CompanyContext(buildPath(root, "first"))));
        scope (exit) company.close();
        const ada = company.org.staff(company.establish(Founding("Acme Ltd", "ada", "Ada", true)));
        // One that was can be finished while its founder is alone there, under other names too.
        assert(company.unfinished.get == ada.id && company.resume(Founding("Acme", "adam", "Adam")) == ada.id);
        assert(company.org.staff(ada.id).name == "Adam" && company.org.staff(ada.id).handle == "ada" && company.db.get("SELECT name FROM company")["name"] == "Acme" && company.context.id == "acme-ltd");
        company.finished();
        assert(company.unfinished.isNull && collectExceptionMsg(company.resume(Founding("Bolt", "bob", "Bob"))) == "This company is already founded.");
    }

    // An empty one that made way leaves no folder, unless something else is in it.
    foreach (more; [false, true])
    {
        import std.file : dirEntries, readText, SpanMode, write;
        import std.range : walkLength;

        const place = buildPath(root, "empty");
        auto empty = new Company(new DB(new CompanyContext(place)));
        empty.isPlaceholder();
        write(empty.context.hostAlivePath, "1");
        if (more)
        {
            mkdirRecurse(buildPath(place, "notes"));
            write(buildPath(place, "notes", "mine.txt"), "mine");
        }
        assert(empty.vacate == !more && place.exists == more);
        if (more) assert(readText(buildPath(place, "notes", "mine.txt")) == "mine" && dirEntries(place, SpanMode.shallow).walkLength == 1);
    }

    // A database the server did not make is kept with all that is in it, though it holds no company.
    auto theirs = new Company(new DB(new CompanyContext(buildPath(root, "theirs"))));
    theirs.db.run("CREATE TABLE kept (word TEXT)");
    theirs.db.run("INSERT INTO kept VALUES ('mine')");
    assert(!theirs.vacate);
    auto again = new DB(new CompanyContext(buildPath(root, "theirs")));
    scope (exit) again.close();
    assert(again.get("SELECT word FROM kept")["word"] == "mine");

    // The next to open the home knows the company by the id it was founded with.
    assert(new CompanyContext(home).id == "acme-ltd" && new CompanyContext(home, "given").id == "given");

    auto other = new Company(new DB(new CompanyContext(buildPath(root, "other"))));
    scope (exit) other.close();
    other.establish(Founding("数学", "ada", "Ada"));
    assert(other.context.id == "company");
}

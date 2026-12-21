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
}

/// Whether nobody has ever been here: only such a home can be founded.
bool unfounded(Company company)
{
    return !company.db.get("SELECT 1 FROM staff UNION ALL SELECT 1 FROM company").found;
}

/**
 * Found a company in an empty home and return its founder, seated as the director. The company's id is made from
 * its name and is its own from then on. A founding that is refused leaves the home as empty as it was.
 */
StaffId establish(Company company, const Founding given)
{
    import std.algorithm : any;
    import std.uni : isControl;

    const name = given.company.strip;
    if (!name.length || name.jsLength > 200 || name.any!(c => isControl(c))) fail("A company name is 1 to 200 characters, on one line.");
    // A name with no letter an id can hold still needs an id.
    const slug = slugify(name), id = slug == "untitled" ? "company" : slug;
    const founder = company.db.tx({
        if (!company.unfounded) throw new HeadcountError("This company is already founded.");
        company.roles.define(DefineRole(slug: "director", title: Nullable!string("Director"),
            description: Nullable!string("Runs the company: decides its direction, its people and its budgets."), can_manage: Nullable!bool(true)));
        const person = company.org.hire(Hire(handle: given.handle, name: given.name, kind: StaffKind.human, position: "director")).id;
        company.db.run("INSERT INTO company (singleton,id,name,home,owner_id) VALUES (1,?,?,?,?)", id, name, company.context.home, person);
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
    }

    // The next to open the home knows the company by the id it was founded with.
    assert(new CompanyContext(home).id == "acme-ltd" && new CompanyContext(home, "given").id == "given");

    auto other = new Company(new DB(new CompanyContext(buildPath(root, "other"))));
    scope (exit) other.close();
    other.establish(Founding("数学", "ada", "Ada"));
    assert(other.context.id == "company");
}

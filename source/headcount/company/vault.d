/// The vault: files and folders kept past the session that made them.
module headcount.company.vault;

import std.conv : to;
import std.file : exists, mkdirRecurse;
import std.path : absolutePath, baseName, buildNormalizedPath, buildPath, dirName, dirSeparator, filenameCmp, isAbsolute, relativePath;
import std.typecons : Nullable;

import headcount.beneath : copyBeneath;
import headcount.db : DB, found, now;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.types;

/// What to keep.
struct Keep
{
    StaffId by;
    SessionId session; /// the session keeping it, zero for none
    string source; /// the file or folder, as a full path
    string beneath; /// the folder it must lie in, no link leading out of it; empty for anywhere
    string title, description;
    string[] tags;
    Nullable!TicketId ticket;
}

/// A kept item as a search lists it.
struct Kept
{
    string id, title, description, file;
    long bytes;
    string[] tags;
    string by;
    Nullable!string ticket;
    string stored; /// the day it was stored
}

/// What a search looks for; an empty search lists the latest.
struct VaultSearch
{
    string query;
    string[] tags;
    Nullable!TicketId ticket;
    long limit = 20;
}

/// Whether a path is a folder's own or lies under it. Both are taken as written: links are not followed.
bool within(string folder, string path)
{
    const root = folder.absolutePath.buildNormalizedPath, target = path.absolutePath.buildNormalizedPath;
    if (!filenameCmp(root, target)) return true;
    return target.length > root.length + 1 && !filenameCmp(target[0 .. root.length], root) && (target[root.length] == '/' || target[root.length] == '\\');
}

private string made(string folder)
{
    mkdirRecurse(folder);
    return folder;
}

final class Vault
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// Keep a copy of a file or folder. It is filed under its own number, tagged, and linked to its ticket if it has one. When the copy fails, nothing of it stays.
    VaultId store(Keep k)
    {
        if (!exists(k.source)) fail("Nothing at " ~ k.source);
        const id = VaultId(db.insert("INSERT INTO vault (title,description,rel_path,staff_id,session_id,ticket_id,created_at) VALUES (?,?,?,?,?,?,?)", k.title, k.description, "", k.by,
            k.session ? Nullable!SessionId(k.session) : Nullable!SessionId.init, k.ticket, now()));
        scope (failure) forget(id);
        const name = "V-" ~ id.to!string;
        // The stored path is written with the host's separator, as it always has been.
        const rel = id.to!string ~ dirSeparator ~ k.source.buildNormalizedPath.baseName;
        const from = k.beneath.length ? k.beneath : k.source.buildNormalizedPath.dirName;
        const bytes = copyBeneath(from, relativePath(k.source.absolutePath.buildNormalizedPath, from.absolutePath.buildNormalizedPath), made(company.context.vaultDir), rel);
        db.run("UPDATE vault SET rel_path=?, bytes=? WHERE id=?", rel, bytes, id);
        if (k.tags.length) company.tags.set(company.refer(id), k.tags);
        if (!k.ticket.isNull) company.links.link("T-" ~ k.ticket.get.to!string, name, k.by);
        company.events.emit(Emit(type: "vault.stored", entity: company.refer(id), actor: k.by, tags: k.tags,
            summary: "@" ~ company.org.staff(k.by).handle ~ " stored " ~ name ~ ` "` ~ k.title ~ `" in the vault` ~ (k.ticket.isNull ? "" : " for T-" ~ k.ticket.get.to!string)));
        return id;
    }

    // Take back an item that was not kept after all, with what was copied of it.
    private void forget(VaultId id) nothrow
    {
        import std.file : rmdirRecurse;

        try
        {
            db.run("DELETE FROM vault WHERE id=?", id);
            const folder = buildPath(company.context.vaultDir, id.to!string);
            if (exists(folder)) rmdirRecurse(folder);
        }
        catch (Exception) {}
    }

    /// Kept items, the latest first.
    Kept[] search(VaultSearch s)
    {
        static struct Row
        {
            VaultId id;
            string title, description, rel_path;
            long bytes;
            StaffId staff_id;
            Nullable!SessionId session_id;
            Nullable!TicketId ticket_id;
            string created_at;
        }

        const like = "%" ~ s.query ~ "%";
        const sql = "SELECT * FROM vault WHERE rel_path<>'' AND (?='' OR title LIKE ? OR description LIKE ?) AND (? IS NULL OR ticket_id=?)"
            ~ (s.tags.length ? " AND id IN " ~ company.tags.taggedIds(Entity.vault, s.tags) : "") ~ " ORDER BY id DESC LIMIT ?";
        Kept[] found;
        foreach (v; db.list!Row(sql, s.query, like, like, s.ticket, s.ticket, s.limit))
            found ~= Kept("V-" ~ v.id.to!string, v.title, v.description, fileName(v.rel_path), v.bytes, company.tags.of(company.refer(v.id)),
                company.org.handleOf(Nullable!StaffId(v.staff_id)), v.ticket_id.isNull ? Nullable!string.init : Nullable!string("T-" ~ v.ticket_id.get.to!string), day(v.created_at));
        return found;
    }

    /// Where a kept item lies.
    string path(VaultId id)
    {
        auto v = db.get("SELECT rel_path FROM vault WHERE id=?", id);
        if (!v.found) fail("No such vault item: V-" ~ id.to!string);
        // An item whose copy never came about names no file: its path would be the whole vault's.
        const kept = v["rel_path"].get!string;
        if (!kept.length) fail("V-" ~ id.to!string ~ " holds nothing: what it was for could not be copied when it was stored.");
        return buildPath(company.context.vaultDir, kept);
    }

    /// Copy a kept item into a folder, under vault/V-n, and return where it went relative to that folder.
    string fetch(VaultId id, string home)
    {
        const from = path(id);
        const dest = buildPath(home, "vault", "V-" ~ id.to!string, fileName(from));
        copyBeneath(from.dirName, from.baseName, made(home), relativePath(dest, home));
        return relativePath(dest, home);
    }

    // The last part of a stored path, whichever separator it was written with.
    private static string fileName(string path)
    {
        import std.string : lastIndexOfAny;

        return path[path.lastIndexOfAny(`/\`) + 1 .. $];
    }
}

unittest
{
    import std.algorithm : startsWith;
    import std.exception : collectException, collectExceptionMsg;
    import std.file : readText, rmdirRecurse, tempDir, write;

    import headcount.company : testCompany;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;

    auto company = testCompany();
    scope (exit) company.close();
    const root = buildPath(tempDir, "headcount-vault-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) rmdirRecurse(root);
    company.db.context = new CompanyContext(root);
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.human)).id;
    const ticket = company.tickets.create(CreateTicket(by: ada, title: "Measure the store"));
    const home = buildPath(company.context.home, "work");
    mkdirRecurse(buildPath(home, "report", "data"));
    write(buildPath(home, "report", "summary.md"), "Fast.");
    write(buildPath(home, "report", "data", "runs.csv"), "1,2,3\n");

    assert(within(home, buildPath(home, "report")) && within(home, home) && !within(home, home ~ "-other") && !within(home, buildPath(home, "..", "elsewhere")));
    assert(collectExceptionMsg(company.vault.store(Keep(by: ada, source: buildPath(home, "none"), title: "x"))) == "Nothing at " ~ buildPath(home, "none"));

    // A folder is kept whole, with its size, tags and a link from its ticket.
    const id = company.vault.store(Keep(by: ada, source: buildPath(home, "report"), title: "Store timings", description: "Three runs", tags: ["perf"], ticket: Nullable!TicketId(ticket)));
    assert(readText(buildPath(company.vault.path(id), "data", "runs.csv")) == "1,2,3\n");
    const single = company.vault.store(Keep(by: ada, source: buildPath(home, "report", "summary.md"), title: "Summary"));
    auto all = company.vault.search(VaultSearch());
    assert(all.length == 2 && all[0].id == "V-2" && all[0].file == "summary.md" && all[0].bytes == 5 && all[0].ticket.isNull);
    assert(all[1].file == "report" && all[1].bytes == 11 && all[1].tags == ["perf"] && all[1].by == "@ada" && all[1].ticket.get == "T-1");
    assert(company.vault.search(VaultSearch(query: "timings")).length == 1 && company.vault.search(VaultSearch(tags: ["perf"])).length == 1
        && company.vault.search(VaultSearch(ticket: Nullable!TicketId(ticket)))[0].id == "V-1" && !company.vault.search(VaultSearch(query: "nothing")).length);
    assert(company.links.of(company.refer(ticket)).length == 1);

    // Fetched, it lands under vault/V-n of the folder asked for.
    const other = buildPath(company.context.home, "later");
    assert(company.vault.fetch(single, other) == buildPath("vault", "V-2", "summary.md") && readText(buildPath(other, "vault", "V-2", "summary.md")) == "Fast.");
    const fetched = buildPath(other, "vault", "V-1", "report", "data");
    assert(company.vault.fetch(id, other) == buildPath("vault", "V-1", "report") && exists(buildPath(fetched, "runs.csv")));
    // Fetched again, it takes the earlier copy's place, but goes through no link that was put there.
    write(buildPath(fetched, "runs.csv"), "changed");
    company.vault.fetch(id, other);
    assert(readText(buildPath(fetched, "runs.csv")) == "1,2,3\n");
    {
        import std.file : dirEntries, remove, rmdir, SpanMode;
        import headcount.beneath : NotBeneath;

        // Below the copy a link leads out of the home; on the way to it, to another folder of the same home.
        const item = buildPath(other, "vault", "V-1"), away = buildPath(root, "away"), own = buildPath(other, "mine");
        mkdirRecurse(away);
        mkdirRecurse(buildPath(own, "report", "data"));
        write(buildPath(own, "report", "data", "runs.csv"), "mine");
        foreach (link, target; [fetched: away, item: own])
        {
            rmdirRecurse(link);
            version (Windows)
            {
                import std.process : execute;

                assert(!execute(["cmd", "/c", "mklink", "/J", link, target]).status);
            }
            else
            {
                import std.file : symlink;

                symlink(target, link);
            }
            assert(cast(NotBeneath) collectException(company.vault.fetch(id, other)) !is null, link);
            version (Windows) rmdir(link);
            else remove(link);
            company.vault.fetch(id, other);
        }
        assert(dirEntries(away, SpanMode.shallow).empty && readText(buildPath(own, "report", "data", "runs.csv")) == "mine" && !exists(buildPath(own, "report", "summary.md")));
    }
    assert(collectExceptionMsg(company.vault.path(VaultId(9))) == "No such vault item: V-9");

    // A copy that fails leaves neither an item nor files behind; one left by an earlier version is not listed, and holds nothing.
    assert(collectException(company.vault.store(Keep(by: ada, source: buildPath(home, "report", "data"), beneath: buildPath(home, "report", "summary.md"), title: "Out of place"))) !is null);
    assert(company.vault.search(VaultSearch()).length == 2 && !exists(buildPath(company.context.vaultDir, "3")) && collectExceptionMsg(company.vault.path(VaultId(3))) == "No such vault item: V-3");
    // Nor does one that fails with part of it copied, or with all of it copied and the item not yet named.
    const partly = buildPath(company.context.vaultDir, "3");
    mkdirRecurse(buildPath(partly, "report", "summary.md", "in the way"));
    assert(collectException(company.vault.store(Keep(by: ada, source: buildPath(home, "report"), title: "Partly"))) !is null);
    assert(company.vault.search(VaultSearch()).length == 2 && !exists(partly) && !company.db.get("SELECT 1 FROM vault WHERE title='Partly'").found);
    company.db.run("CREATE TEMP TRIGGER unnamed BEFORE UPDATE ON vault BEGIN SELECT RAISE(ABORT, 'no room'); END");
    assert(collectException(company.vault.store(Keep(by: ada, source: buildPath(home, "report"), title: "Whole"))) !is null);
    company.db.run("DROP TRIGGER unnamed");
    assert(!exists(partly) && !company.db.get("SELECT 1 FROM vault WHERE title='Whole'").found);
    company.db.run("INSERT INTO vault (id,title,description,rel_path,staff_id,created_at) VALUES (7,'Half','','',?,?)", ada, now());
    assert(company.vault.search(VaultSearch()).length == 2 && collectExceptionMsg(company.vault.fetch(VaultId(7), other)).startsWith("V-7 holds nothing"));
}

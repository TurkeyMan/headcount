/// Tools for the vault: keeping a session's files past its end, and getting them back.
module headcount.tools.vault;

import std.path : absolutePath, buildNormalizedPath, buildPath, isAbsolute;
import std.typecons : Nullable;

import headcount.beneath : NotBeneath;
import headcount.company.types;
import headcount.company.vault : Keep, Kept, VaultSearch, within;
import headcount.tools : Caller, doc, optional, RefArg, tool;

alias thisModule = headcount.tools.vault;

private enum TAGS = "Relevance tags, lowercase (shared vocabulary across KB, conversations, tickets; see tags_list)";

// The home folder of the session a call comes from; null for a person at the web client.
private string homeOf(ref Caller c) => c.session ? c.company.sessions.get(c.session).home_dir.get(null) : null;

struct VaultStore
{
    @doc("Path inside your home directory") string path;
    string title;
    Nullable!string description;
    @doc(TAGS) @optional string[] tags;
    @doc("Related ticket") Nullable!RefArg ticket;
}

@tool("vault_store", "Keep a file or directory from your workspace in the company vault so it survives your session (reports, datasets, build outputs worth keeping). Your home directory is deleted when the session ends; anything not stored here or in a granted workdir is lost.")
string vaultStore(ref Caller c, VaultStore a)
{
    import std.conv : to;

    const home = homeOf(c);
    const source = (home.length && !a.path.isAbsolute ? buildPath(home, a.path) : a.path.absolutePath).buildNormalizedPath;
    if (home.length && !within(home, source)) fail("You can only store things from your own home directory.");
    Keep keep = {by: c.staff, session: c.session, source: source, beneath: home, title: a.title, description: a.description.get(""), tags: a.tags};
    if (!a.ticket.isNull) keep.ticket = TicketId(a.ticket.get.id);
    try return "Stored as V-" ~ c.company.vault.store(keep).to!string;
    catch (NotBeneath) fail("You can only store things from your own home directory, and not through a link.");
}

struct VaultFind
{
    Nullable!string query;
    @doc(TAGS) @optional string[] tags;
    @doc("ticket") Nullable!RefArg ticket;
}

@tool("vault_search", "Find retained outputs in the vault.")
Kept[] vaultSearch(ref Caller c, VaultFind a)
{
    VaultSearch s = {query: a.query.get(""), tags: a.tags};
    if (!a.ticket.isNull) s.ticket = TicketId(a.ticket.get.id);
    return c.company.vault.search(s);
}

struct VaultFetch
{
    @doc("e.g. V-3") RefArg item;
}

@tool("vault_fetch", "Copy a vault item into your home directory to use it.")
string vaultFetch(ref Caller c, VaultFetch a)
{
    const home = homeOf(c);
    const id = VaultId(a.item.id);
    try return home.length ? "Copied to " ~ c.company.vault.fetch(id, home) : c.company.vault.path(id);
    catch (NotBeneath) fail("The vault folder in your home is a link. Remove it, and fetch again.");
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir, write;

    import vibe.data.json : Json;

    import headcount.company : testCompany;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire;
    import headcount.db : now;
    import headcount.tools : allTools;

    auto company = testCompany();
    scope (exit) company.close();
    const root = buildPath(tempDir, "headcount-vault-tools-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) rmdirRecurse(root);
    company.db.context = new CompanyContext(root);
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    const home = buildPath(root, "homes", "S-1-ada");
    mkdirRecurse(home);
    write(buildPath(home, "notes.md"), "Kept.");
    write(buildPath(root, "secret.txt"), "Not ada's.");
    const session = SessionId(company.db.insert("INSERT INTO sessions (staff_id,status,home_dir,created_at,updated_at) VALUES (?,?,?,?,?)", ada, "running", home, now(), now()));
    auto tools = allTools();
    auto asAda = Caller(company, ada, session);

    // A session keeps only what lies in its own home, and gets things back under it.
    assert(collectExceptionMsg(tools.call(asAda, "vault_store", Json(["path": Json("../../secret.txt"), "title": Json("x")]))) == "You can only store things from your own home directory.");
    assert(collectExceptionMsg(tools.call(asAda, "vault_store", Json(["path": Json(buildPath(root, "secret.txt")), "title": Json("x")])))
        == "You can only store things from your own home directory.");
    assert(tools.call(asAda, "vault_store", Json(["path": Json("notes.md"), "title": Json("Notes"), "tags": Json([Json("perf")])])).value == "Stored as V-1");
    auto found = tools.call(asAda, "vault_search", Json(["query": Json("Notes")])).value;
    assert(found.length == 1 && found[0]["id"] == "V-1" && found[0]["file"] == "notes.md" && found[0]["bytes"] == 5 && found[0]["by"] == "@ada" && found[0]["ticket"].type == Json.Type.null_);
    assert(tools.call(asAda, "vault_fetch", Json(["item": Json("V-1")])).value == "Copied to " ~ buildPath("vault", "V-1", "notes.md") && exists(buildPath(home, "vault", "V-1", "notes.md")));

    version (Posix)
    {
        import std.file : symlink;

        // Nor does a link in the home lead the server out of it, either way.
        symlink(root, buildPath(home, "out"));
        assert(collectExceptionMsg(tools.call(asAda, "vault_store", Json(["path": Json("out/secret.txt"), "title": Json("x")])))
            == "You can only store things from your own home directory, and not through a link.");
        rmdirRecurse(buildPath(home, "vault"));
        symlink(root, buildPath(home, "vault"));
        assert(collectExceptionMsg(tools.call(asAda, "vault_fetch", Json(["item": Json("V-1")]))) == "The vault folder in your home is a link. Remove it, and fetch again."
            && !exists(buildPath(root, "V-1")));
    }
}

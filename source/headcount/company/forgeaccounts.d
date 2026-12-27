/**
 * The company's accounts on its forges, the repositories each may reach, and the projects those are linked to.
 *
 * An account is staged by a manager with a reference to a credential an operator holds, never the credential.
 * Its generation counts every change, so that whoever read it can tell when it has moved. A project links
 * the approved repositories it works in, each with a base branch and whether the project may write there.
 * A repository may require checks; a project may hold its sign-offs until they pass.
 */
module headcount.company.forgeaccounts;

import std.algorithm : all, any, canFind, endsWith, filter, map, startsWith;
import std.array : array;
import std.ascii : isAlphaNum, isDigit;
import std.conv : to;
import std.string : indexOf, strip, toLower;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.db : DB, found, now, timestamp;
public import headcount.forge.checks : RequiredCheck;
import headcount.forge.http : Wire;
import headcount.forge.repository : ForgeRefused, ForgeRepository = Repository;
import headcount.forge.tokens : TokenStore;
import headcount.company : Company;
import headcount.company.types;

/// The authority of the one forge accounts are held on.
enum GITHUB_API = "https://api.github.com";

/// An account that holds a person's token rather than an installation of the app.
enum GITHUB_PAT = "github_pat";

/// Commits behind its base at which a pull request's author is nudged, where the company has not said.
enum DEFAULT_BEHIND_LIMIT = 5;

/// What a link or an account may do to a repository.
enum ForgeAccess : string
{
    readWrite = "read_write",
    readOnly = "read_only",
}

/// A repository an account is approved to reach.
struct Repository
{
    string name; /// owner/name
    string id; /// the forge's own number for it, which survives a rename
    string base;
}

/// An account to stage, or to stage again.
struct Connection
{
    Nullable!long account;
    Nullable!long expectedGeneration;
    string installation;
    string credentialRef;
    Repository[] repositories;
}

/// Who a token was verified to belong to.
struct TokenOwner
{
    string id, login;
    Nullable!string label;
}

/// A token to connect an account with: a new account, or one there already as it was at a generation.
struct TokenGiven
{
    string token;
    string label;
    Nullable!long account;
    Nullable!long expectedGeneration;
}

/// What is said of a token or a label that cannot be one.
enum TOKEN_WANTED = "Enter a GitHub personal access token and an optional account label.";

/// A change to what a repository requires, to whether a project waits for it, or both.
struct CiPolicy
{
    long account = 1;
    Nullable!string repository;
    Nullable!(RequiredCheck[]) checks;
    Nullable!string project;
    Nullable!bool gate;
}

/// A project's link to a repository; a null base removes it.
struct ProjectLink
{
    string project;
    long account;
    string repository;
    Nullable!string base;
    Nullable!ForgeAccess access;
}

private bool isWord(dchar c) => c < 128 && (isAlphaNum(cast(char) c) || c == '_');

// owner/name, as a forge spells it.
private bool isRepositoryName(string s)
{
    const slash = s.indexOf('/');
    if (slash <= 0 || slash == s.length - 1) return false;
    const owner = s[0 .. slash], name = s[slash + 1 .. $];
    return owner.all!(c => c < 128 && (isAlphaNum(cast(char) c) || c == '-')) && name.all!(c => isWord(c) || c == '.' || c == '-') && name != "." && name != "..";
}

// A whole number as a forge issues them: no sign, no leading zero.
private bool isForgeNumber(string s) => s.length >= 1 && s.length <= 19 && s[0] != '0' && s.all!(c => c < 128 && isDigit(cast(char) c));

private bool isBranch(string s)
{
    return s.length >= 1 && s.length <= 200 && !s.canFind("..") && s[0] != '/' && s[$ - 1] != '/' && s.all!(c => isWord(c) || c == '.' || c == '/' || c == '-');
}

// Whether text looks like a credential itself, which is never to be stored.
private bool isSecret(string s)
{
    return s.canFind("-----BEGIN") || s.startsWith("github_pat_") || (s.length > 3 && s[0 .. 2] == "gh" && "pousr".canFind(s[2]) && s[3] == '_');
}

private bool isCredentialRef(string s)
{
    return s.length >= 1 && s.length <= 200 && s[0] < 128 && isAlphaNum(s[0]) && s[1 .. $].all!(c => isWord(c) || ".:/-".canFind(c)) && !isSecret(s);
}

final class ForgeAccounts
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    private void manager(StaffId by)
    {
        if (!company.org.canManage(company.org.staff(by))) fail("Only a manager or human can change forge configuration.");
    }

    private ProjectId projectOf(string reference)
    {
        auto row = db.get("SELECT id FROM projects WHERE slug=?", reference.toLower.startsWith("p:") ? reference[2 .. $] : reference);
        if (!row.found) fail("No such project.");
        return ProjectId(row["id"].get!long);
    }

    private void moved(ProjectId project)
    {
        db.run("INSERT INTO forge_project_revisions VALUES (?,1) ON CONFLICT(project_id) DO UPDATE SET revision=revision+1", project);
    }

    private Repository[] checked(Repository[] given)
    {
        Repository[] list;
        foreach (r; given)
        {
            const name = r.name.strip.toLower;
            if (!isRepositoryName(name)) fail("Repository names must be owner/name.");
            if (!isForgeNumber(r.id)) fail("Repositories need a numeric GitHub repository ID.");
            if (!isBranch(r.base)) fail("Repositories need a valid base branch.");
            if (list.any!(o => o.name == name || o.id == r.id)) fail("A repository is listed twice.");
            list ~= Repository(name, r.id, r.base);
        }
        return list;
    }

    /// Stage an account on an operator's reference. Its owner stays unverified until a broker vouches for it.
    Json stage(StaffId by, Connection c)
    {
        return write(by, c, null, Nullable!TokenOwner.init);
    }

    /// Stage an installation whose owner a forge service has verified.
    Json stageVerified(StaffId by, Connection c, string owner)
    {
        if (!isForgeNumber(owner)) fail("The forge service did not verify the GitHub owner.");
        return write(by, c, owner, Nullable!TokenOwner.init);
    }

    /// Connect a person's token, verified to be theirs.
    Json connectToken(StaffId by, Connection c, TokenOwner owner)
    {
        return write(by, c, owner.id, Nullable!TokenOwner(owner));
    }

    /// Stage an installation by the alias an operator enrolled its credential under.
    Json stageEnrolled(StaffId by, Connection c, string enrollmentAlias)
    {
        manager(by);
        const sound = enrollmentAlias.length >= 1 && enrollmentAlias.length <= 80 && enrollmentAlias[0] < 128 && isAlphaNum(enrollmentAlias[0])
            && enrollmentAlias[1 .. $].all!(ch => isWord(ch) || ch == '-') && !isSecret(enrollmentAlias);
        if (!sound) fail("Use the non-secret enrollment alias issued by the operator.");
        c.credentialRef = "enrollment:" ~ enrollmentAlias;
        return stage(by, c);
    }

    private Json write(StaffId by, Connection c, string owner, Nullable!TokenOwner token)
    {
        manager(by);
        const provider = token.isNull ? "github" : GITHUB_PAT;
        if (token.isNull && !isForgeNumber(c.installation)) fail("installation_id is the numeric GitHub App installation ID.");
        if (!isCredentialRef(c.credentialRef)) fail("credential_ref names a credential the operator broker holds. Never pass the credential itself.");
        const repos = checked(c.repositories);
        if (token.isNull && !repos.length) fail("Approve at least one repository.");
        return db.tx({
            auto matching = db.get("SELECT * FROM forge_accounts WHERE provider=? AND authority=? AND installation_id=?", provider, GITHUB_API, c.installation);
            auto current = c.account.isNull ? matching : db.get("SELECT * FROM forge_accounts WHERE id=?", c.account.get);
            if (!c.account.isNull && !current.found) fail("No such forge account.");
            string ownerOf(Json row) => row["owner_id"].type == Json.Type.string ? row["owner_id"].get!string : null;
            if (current.found && current["provider"].get!string != provider) fail("Choose an account with the same GitHub connection method.");
            if (!token.isNull && current.found && ownerOf(current) != owner) fail("Use a token for the GitHub user who owns this account.");
            if (current.found && ownerOf(current) !is null && owner is null) fail("Reconnect a verified account through Connect GitHub.");
            if (matching.found && (!current.found || matching["id"] != current["id"])) fail("This installation already has a company forge account.");
            if (!c.expectedGeneration.isNull && c.expectedGeneration.get != (current.found ? current["generation"].get!long : 0)) fail("The forge account changed. Reload and try again.");

            const id = current.found ? current["id"].get!long
                : db.insert("INSERT INTO forge_accounts (provider,authority,installation_id,generation,state,updated_at) VALUES (?,?,?,0,'staged',?)", provider, GITHUB_API, c.installation, now());
            // A repository is kept, with the projects linked to it, only while the account is still the same owner's.
            const same = current.found && current["installation_id"].get!string == c.installation && ownerOf(current) == owner;
            foreach (old; db.all("SELECT repo_id FROM forge_account_repositories WHERE account_id=?", id))
            {
                const repo = old["repo_id"].get!string;
                if (same && repos.any!(r => r.id == repo)) continue;
                foreach (link; db.all("SELECT project_id FROM forge_project_repositories WHERE account_id=? AND repo_id=?", id, repo)) moved(ProjectId(link["project_id"].get!long));
                db.run("DELETE FROM forge_account_repositories WHERE account_id=? AND repo_id=?", id, repo);
            }
            // Names are unique within an account; setting them aside first lets two repositories exchange theirs.
            db.run("UPDATE forge_account_repositories SET name=':' || repo_id WHERE account_id=?", id);
            foreach (r; repos)
                db.run("INSERT INTO forge_account_repositories (account_id,repo_id,name,base) VALUES (?,?,?,?) ON CONFLICT(account_id,repo_id) DO UPDATE SET name=excluded.name,base=excluded.base",
                    id, r.id, r.name, r.base);
            db.run("UPDATE forge_accounts SET installation_id=?, owner_id=?, credential_ref=?, github_login=?, label=?, generation=generation+1, state=?, detail=?, paused_until=NULL, "
                ~ "updated_by=?, updated_at=? WHERE id=?", c.installation, owner is null ? Nullable!string.init : Nullable!string(owner), c.credentialRef,
                token.isNull ? Nullable!string.init : Nullable!string(token.get.login), token.isNull ? Nullable!string.init : token.get.label, owner is null ? "staged" : "ok",
                owner is null ? Nullable!string("Awaiting broker verification.") : Nullable!string.init, by, now(), id);
            return view(id);
        });
    }

    /// Disconnect an account. Its projects keep their links, and whatever waits on it goes on waiting.
    Json disconnect(StaffId by, long id = 1, Nullable!long expectedGeneration = Nullable!long.init, bool tokensToo = false)
    {
        manager(by);
        return db.tx({
            auto current = db.get("SELECT * FROM forge_accounts WHERE id=?", id);
            if (!current.found)
            {
                if (!expectedGeneration.isNull) fail("No such forge account.");
                return view(id);
            }
            if (!expectedGeneration.isNull && expectedGeneration.get != current["generation"].get!long) fail("The forge account changed. Reload and try again.");
            if (current["provider"].get!string == GITHUB_PAT && !tokensToo) fail("Disconnect GitHub token accounts in Company Settings.");
            db.run("UPDATE forge_accounts SET credential_ref=NULL, generation=generation+1, state='disconnected', detail='Disconnected by a manager.', paused_until=NULL, updated_by=?, updated_at=? "
                ~ "WHERE id=?", by, now(), id);
            return view(id);
        });
    }

    // ── accounts connected with a person's token ──

    /// Whether tokens are kept here, without which no account can be connected with one.
    bool keepsTokens() const => tokens !is null;

    private Json tokenAccount(long id, long generation)
    {
        auto row = db.get("SELECT id,installation_id,credential_ref,label FROM forge_accounts WHERE provider=? AND id=? AND generation=?", GITHUB_PAT, id, generation);
        if (!row.found) fail("The GitHub token account changed. Reload and try again.");
        return row;
    }

    // Whose a token is and what it reaches, as the forge says now. Waits for the forge.
    private Connection reached(string token, out TokenOwner owner)
    {
        import headcount.forge : ForgeError;
        import headcount.forge.githubapi : GitHubApi;
        import headcount.forge.http : Network;

        try
        {
            const held = new GitHubApi(wire is null ? new Network : wire, token).holding();
            owner = TokenOwner(held.id, held.login);
            return Connection(repositories: held.repositories.map!(r => Repository(r.name, r.id, r.base)).array);
        }
        catch (ForgeError e) fail(e.msg);
    }

    /**
     * Connect an account with a person's token, or give one that is connected another token of the same
     * person. The forge is asked whose the token is and what it reaches, which takes a while; `authorized`
     * says afterwards whether the one who asked may still do this.
     */
    Json connectWith(StaffId by, TokenGiven given, scope bool delegate() authorized)
    {
        import std.utf : byDchar;
        import std.range : walkLength;
        import std.uuid : randomUUID;
        import headcount.forge.tokens : isToken, newTokenRef;

        if (tokens is null) fail("GitHub token sign-in is unavailable.");
        const token = given.token.strip, label = given.label.strip;
        if (token.length > 512 || !isToken(token) || label.byDchar.walkLength > 80 || label.any!(c => c < 0x20 || c == 0x7f) || given.account.isNull != given.expectedGeneration.isNull)
            fail(TOKEN_WANTED);
        if (label.length && (label.canFind(token) || label.toLower.canFind("github_pat_") || label.toLower.canFind("ghp_"))) fail("The account label must not contain a token.");
        auto account = given.account.isNull ? Json.undefined : tokenAccount(given.account.get, given.expectedGeneration.get);
        TokenOwner owner;
        auto c = reached(token, owner);
        if (!authorized()) fail("The browser authorization changed. Reload and try again.");
        owner.label = label.length ? Nullable!string(label) : Nullable!string.init;
        c.account = given.account;
        c.expectedGeneration = given.expectedGeneration;
        c.installation = account.found ? account["installation_id"].get!string : randomUUID().toString;
        c.credentialRef = newTokenRef();
        Json saved;
        try
            saved = db.tx({
                auto view = connectToken(by, c, owner);
                // The token is kept before the account that names it is.
                tokens.put(company.context.id, c.credentialRef, token);
                return view;
            });
        catch (Exception e)
        {
            try tokens.drop(company.context.id, c.credentialRef);
            catch (Exception) {} // what is left is swept when the server next starts
            throw e;
        }
        // The token it had is dropped only now, so that an account whose change failed still has one.
        if (account.found && account["credential_ref"].type == Json.Type.string) tokens.drop(company.context.id, account["credential_ref"].get!string);
        return saved;
    }

    /// Read again what an account's token reaches.
    Json refreshToken(StaffId by, long id, long generation, scope bool delegate() authorized)
    {
        auto account = tokenAccount(id, generation);
        const reference = account["credential_ref"].type == Json.Type.string ? account["credential_ref"].get!string : null;
        auto token = reference is null || tokens is null ? Nullable!string.init : tokens.read(company.context.id, reference);
        if (token.isNull) fail("Reconnect this account to refresh its repositories.");
        TokenOwner owner;
        auto c = reached(token.get, owner);
        if (!authorized()) fail("The browser authorization changed. Reload and try again.");
        owner.label = account["label"].type == Json.Type.string ? Nullable!string(account["label"].get!string) : Nullable!string.init;
        c.account = id;
        c.expectedGeneration = generation;
        c.installation = account["installation_id"].get!string;
        c.credentialRef = reference;
        return connectToken(by, c, owner);
    }

    /// Disconnect an account connected with a token, and forget the token.
    Json disconnectToken(StaffId by, long id, long generation)
    {
        if (tokens is null) fail("Choose a current GitHub token account.");
        auto account = tokenAccount(id, generation);
        auto saved = disconnect(by, id, Nullable!long(generation), true);
        if (account["credential_ref"].type == Json.Type.string) tokens.drop(company.context.id, account["credential_ref"].get!string);
        return saved;
    }

    /// Let an account push and change pull requests, or take that away. Only a human manager decides this, and only for a token.
    Json setAccess(StaffId by, long id, long generation, ForgeAccess access)
    {
        const actor = company.org.staff(by);
        if (actor.kind != StaffKind.human || actor.status != StaffStatus.active || !company.org.canManage(actor)) fail("Only a human company manager can change forge write access.");
        return db.tx({
            auto row = db.get("SELECT * FROM forge_accounts WHERE id=?", id);
            if (!row.found || row["generation"].get!long != generation) fail("The forge account changed. Reload and try again.");
            if (row["provider"].get!string != GITHUB_PAT && access == ForgeAccess.readWrite) fail("GitHub App accounts are read-only. Connect a GitHub token to allow pushes and PR changes.");
            if (row["access"].get!string != access) db.run("UPDATE forge_accounts SET access=?, updated_by=?, updated_at=? WHERE id=?", cast(string) access, by, now(), id);
            return view(id);
        });
    }

    /// Refuse unless an account is connected and may write, in words that say what a manager must change.
    void requireWritable(long account)
    {
        auto row = db.get("SELECT * FROM forge_accounts WHERE id=?", account);
        if (!row.found || row["credential_ref"].type != Json.Type.string || row["owner_id"].type != Json.Type.string || row["state"].get!string == "disconnected")
            fail("The forge account for this repository is not connected. A manager reconnects it in Company Settings.");
        if (row["access"].get!string != ForgeAccess.readWrite)
            fail("The forge account for this repository is read-only. A human manager allows writes in Company Settings → Forge accounts.");
    }

    /// Refuse unless a project's link to a repository lets it write there.
    void requireWritableLink(ProjectId project, string repository)
    {
        auto link = db.get("SELECT p.access, j.slug FROM forge_project_repositories p JOIN projects j ON j.id=p.project_id WHERE p.project_id=? AND p.repo_id=?", project, repository);
        if (!link.found) fail("The project no longer links this repository.");
        if (link["access"].get!string != ForgeAccess.readWrite)
            fail("P:" ~ link["slug"].get!string ~ " links this repository read-only. A manager allows writes under Projects → Forge repositories.");
    }

    /// Change what a repository requires, whether a project waits for it, or both. Turning a gate off signs off what only it was holding.
    Json setCiPolicy(StaffId by, CiPolicy p)
    {
        manager(by);
        if (p.repository.isNull != p.checks.isNull) fail("Give repository and checks together.");
        if (p.project.isNull != p.gate.isNull) fail("Give project and gate together.");
        if (p.repository.isNull && p.project.isNull) fail("Nothing to change.");
        return db.tx({
            TicketId[] released;
            if (!p.repository.isNull)
            {
                auto repo = db.get("SELECT repo_id FROM forge_account_repositories WHERE account_id=? AND name=?", p.account, p.repository.get.strip.toLower);
                if (!repo.found) fail("Select an approved repository on this account.");
                auto checks = p.checks.get.map!(c => RequiredCheck(c.name.strip, c.publisher.strip)).array;
                if (checks.any!(c => !c.name.length || !c.publisher.length || c.name.length > 200 || c.publisher.length > 200)) fail("Each check needs a name and a trusted publisher.");
                db.run("DELETE FROM forge_account_ci_requirements WHERE account_id=? AND repo_id=?", p.account, repo["repo_id"].get!string);
                foreach (c; checks) db.run("INSERT OR IGNORE INTO forge_account_ci_requirements VALUES (?,?,?,?)", p.account, repo["repo_id"].get!string, c.name, c.publisher);
                db.run("UPDATE forge_accounts SET generation=generation+1, updated_by=?, updated_at=? WHERE id=?", by, now(), p.account);
            }
            if (!p.project.isNull)
            {
                const project = projectOf(p.project.get);
                if (p.gate.get) db.run("INSERT INTO forge_ci_projects (project_id,enforced) VALUES (?,1) ON CONFLICT(project_id) DO UPDATE SET enforced=1", project);
                else if (db.run("DELETE FROM forge_ci_projects WHERE project_id=?", project).changes) released = company.reviews.releaseHeld(project);
            }
            auto v = view(p.account);
            if (released.length) v["released"] = Json(released.map!(t => Json("T-" ~ t.value.to!string)).array);
            return v;
        });
    }

    /// Link an approved repository to a project, change the link, or with a null base remove it. Returns the project's links.
    Json link(StaffId by, ProjectLink l)
    {
        manager(by);
        if (!l.base.isNull && !isBranch(l.base.get)) fail("Enter a valid base branch.");
        return db.tx({
            const project = projectOf(l.project);
            auto current = db.get("SELECT account_id,base,access FROM forge_project_repositories WHERE project_id=? AND repo_id=?", project, l.repository);
            if (l.base.isNull)
            {
                if (!current.found || current["account_id"].get!long != l.account) fail("The project repository has changed. Reload and try again.");
                db.run("DELETE FROM forge_project_repositories WHERE project_id=? AND repo_id=?", project, l.repository);
            }
            else
            {
                if (!db.get("SELECT 1 FROM forge_account_repositories WHERE account_id=? AND repo_id=?", l.account, l.repository).found) fail("Select an approved repository on this account.");
                // Linking starts the clone, and saving a link again retries one that failed. Its error stays, so that its recovery is reported.
                db.run("UPDATE forge_repository_clones SET state='cloning' WHERE repo_id=? AND state='failed'", l.repository);
                const string access = !l.access.isNull ? l.access.get : current.found ? current["access"].get!string : ForgeAccess.readWrite;
                if (current.found && current["account_id"].get!long == l.account && current["base"].get!string == l.base.get && current["access"].get!string == access) return links(project);
                db.run("INSERT INTO forge_project_repositories (project_id,account_id,repo_id,base,access) VALUES (?,?,?,?,?) "
                    ~ "ON CONFLICT(project_id,repo_id) DO UPDATE SET account_id=excluded.account_id,base=excluded.base,access=excluded.access", project, l.account, l.repository, l.base.get, access);
            }
            moved(project);
            return links(project);
        });
    }

    /// The repositories a project is linked to, and how far along the host's copy of each is.
    Json links(ProjectId project)
    {
        return Json(db.all("SELECT p.account_id,p.repo_id,r.name,p.base,p.access, COALESCE(c.state,'pending') AS clone_state, c.error AS clone_error FROM forge_project_repositories p "
            ~ "JOIN forge_account_repositories r USING (account_id,repo_id) LEFT JOIN forge_repository_clones c ON c.repo_id=p.repo_id WHERE p.project_id=? ORDER BY r.name,p.repo_id", project));
    }

    /// The same, of a project by its name.
    Json links(string project) => links(projectOf(project));

    /// The checks a repository requires.
    RequiredCheck[] requiredChecks(long account, string repository)
    {
        return db.all("SELECT name,publisher FROM forge_account_ci_requirements WHERE account_id=? AND repo_id=? ORDER BY name,publisher", account, repository)
            .map!(r => RequiredCheck(r["name"].get!string, r["publisher"].get!string)).array;
    }

    // ── reaching the forge with an account ──

    /// Where the tokens of its accounts are kept. A server that keeps none can reach no forge.
    TokenStore tokens;

    /// What carries its requests to a forge: the network, unless something else is put here.
    Wire wire;

    /**
     * The token of an account for one repository it lists, to read with or, with `write`, to change things
     * with. Refuses in words that say what a manager must change.
     */
    string token(long account, string repository, bool write = false)
    {
        auto row = db.get("SELECT provider,credential_ref,owner_id,state,access FROM forge_accounts WHERE id=?", account);
        if (!row.found || row["credential_ref"].type != Json.Type.string || row["owner_id"].type != Json.Type.string || row["state"].get!string == "disconnected")
            fail("The forge account for this repository is not connected. A manager reconnects it in Company Settings.");
        if (!repository.length || !repository.all!isDigit || !db.get("SELECT 1 FROM forge_account_repositories WHERE account_id=? AND repo_id=?", account, repository).found)
            fail("The forge account no longer lists this repository.");
        if (write && (row["access"].get!string != ForgeAccess.readWrite || row["provider"].get!string != GITHUB_PAT))
            fail("The forge account for this repository is read-only. A human manager allows writes in Company Settings → Forge accounts.");
        // An installation of the app is read through a token it issues for the moment, which this server does not ask for yet.
        if (row["provider"].get!string != GITHUB_PAT) fail("GitHub did not issue a repository read token. The GitHub App needs Contents: Read on this repository.");
        auto kept = tokens is null ? Nullable!string.init : tokens.read(company.context.id, row["credential_ref"].get!string);
        if (kept.isNull) fail("Serve has no stored GitHub token for this account. Reconnect it in Company Settings.");
        return kept.get;
    }

    /// A repository opened with an account's token, under the name it has now. Waits for the forge.
    ForgeRepository open(long account, string repository, bool write = false)
    {
        import headcount.forge.githubapi : GitHubApi;
        import headcount.forge.http : Network;

        return new GitHubApi(wire is null ? new Network : wire, token(account, repository, write)).open(repository);
    }

    /// The same in two steps, for a thread that may not wait: what this returns is called on one that may.
    ForgeRepository delegate() opening(long account, string repository, bool write = false)
    {
        import headcount.forge.githubapi : GitHubApi;
        import headcount.forge.http : Network;

        auto api = new GitHubApi(wire is null ? new Network : wire, token(account, repository, write));
        return () => cast(ForgeRepository) api.open(repository);
    }

    /// The generation an account is at, by which what was read with it is known to be its own still. Zero when it is gone.
    long generation(long account)
    {
        auto row = db.get("SELECT generation FROM forge_accounts WHERE id=?", account);
        return row.found ? row["generation"].get!long : 0;
    }

    /// Whether an account, as it was at a generation, may be read with at a moment given in milliseconds.
    bool canRead(long account, long generation, long at)
    {
        return db.get("SELECT 1 FROM forge_accounts WHERE id=? AND generation=? AND state<>'disconnected' AND credential_ref IS NOT NULL AND coalesce(paused_until,0)<=?",
            account, generation, at).found;
    }

    /// Until when the forge limits an account, in milliseconds since 1970; zero when it does not at the moment given.
    long limitedUntil(long account, long at)
    {
        auto row = db.get("SELECT paused_until FROM forge_accounts WHERE id=? AND state='rate_limited' AND paused_until>?", account, at);
        return row.found ? row["paused_until"].get!long : 0;
    }

    /// How long an account is left alone after the forge turned it away without saying for how long.
    enum BACKOFF_MS = 60_000;

    /**
     * Record how the forge answered an account: well, when `refused` is null; otherwise as it was refused. A
     * limit pauses the account until the forge said to come back, a credential turned away for a minute.
     * Anything else the forge refuses says nothing of the account.
     */
    void health(long account, long generation, const ForgeRefused refused, long at)
    {
        string state = "ok";
        Nullable!string detail;
        Nullable!long until;
        if (refused !is null)
        {
            if (refused.retryAt || refused.status == 429)
            {
                state = "rate_limited";
                detail = "GitHub rate limit; waiting before the next read.";
                until = refused.retryAt > at ? refused.retryAt : at + BACKOFF_MS;
            }
            else if (refused.status == 401 || refused.status == 403)
            {
                state = "denied";
                detail = "GitHub refused access for this connection.";
                until = at + BACKOFF_MS;
            }
            else return;
        }
        db.run("UPDATE forge_accounts SET state=?, detail=?, paused_until=? WHERE id=? AND generation=? AND state<>'disconnected' AND (state<>? OR detail IS NOT ? OR paused_until IS NOT ?)",
            state, detail, until, account, generation, state, detail, until);
    }

    /// Whether any account could be read from at a moment, given in milliseconds.
    bool anyReady(long at)
    {
        return db.get("SELECT 1 FROM forge_accounts WHERE state<>'disconnected' AND credential_ref IS NOT NULL AND coalesce(paused_until,0)<=? LIMIT 1", at).found;
    }

    /// Every account with what it may reach, the one asked for set apart, and the projects that wait for checks.
    Json view(long selected = 1)
    {
        import core.time : msecs;
        import std.datetime : SysTime, unixTimeToStdTime, UTC;

        Json[] accounts;
        Json chosen = Json(["state": Json("disconnected")]);
        foreach (row; db.all("SELECT * FROM forge_accounts ORDER BY id"))
        {
            const id = row["id"].get!long;
            Json[] repos;
            foreach (r; db.all("SELECT * FROM forge_account_repositories WHERE account_id=? ORDER BY name", id))
            {
                const repo = r["repo_id"].get!string;
                repos ~= Json(["name": r["name"], "id": r["repo_id"], "base": r["base"],
                    "required_checks": Json(requiredChecks(id, repo).map!(c => Json(["name": Json(c.name), "publisher": Json(c.publisher)])).array),
                    "projects": Json(db.all("SELECT 'P:' || j.slug project, p.base, p.access FROM forge_project_repositories p JOIN projects j ON j.id=p.project_id "
                        ~ "WHERE p.account_id=? AND p.repo_id=? ORDER BY j.slug", id, repo))]);
            }
            auto account = Json(["id": row["id"], "provider": row["provider"], "authority": row["authority"], "installation_id": row["installation_id"],
                "verified": Json(row["owner_id"].type == Json.Type.string), "access": row["access"], "state": row["state"], "detail": row["detail"],
                "paused_until": row["paused_until"].type == Json.Type.int_
                    ? Json(timestamp(SysTime(unixTimeToStdTime(0), UTC()) + row["paused_until"].get!long.msecs)) : Json(null),
                "generation": row["generation"], "repositories": Json(repos)]);
            if (row["provider"].get!string == GITHUB_PAT)
            {
                account["github_login"] = row["github_login"];
                account["label"] = row["label"];
            }
            accounts ~= account;
            if (id == selected) chosen = account;
        }
        Json[] gated, unconfirmed;
        foreach (g; db.all("SELECT p.slug,g.enforced FROM forge_ci_projects g JOIN projects p ON p.id=g.project_id ORDER BY p.slug"))
            (g["enforced"].get!long ? gated : unconfirmed) ~= Json("P:" ~ g["slug"].get!string);
        return Json(["accounts": Json(accounts), "connection": chosen, "repositories": chosen["repositories"].type == Json.Type.array ? chosen["repositories"] : Json.emptyArray,
            "ci_gate": Json(["active": Json(true), "projects": Json(gated), "awaiting_confirmation": Json(unconfirmed)])]);
    }

    /// The company's own limit on how far behind its base a pull request may fall.
    long behindLimit()
    {
        auto row = db.get("SELECT value FROM company_settings WHERE key='pr.rebase_behind_limit'");
        return row.found ? row["value"].get!string.to!long : DEFAULT_BEHIND_LIMIT;
    }

    /// Set how far behind its base a pull request may fall before its author is nudged: for the company, or for one project; null clears.
    Json setBehindLimit(StaffId by, Nullable!long limit, string project = null)
    {
        if (!company.org.canManage(company.org.staff(by))) fail("Only a manager or human can set PR policy.");
        if (!limit.isNull && (limit.get < 0 || limit.get > 1000)) fail("behind_limit is a whole number from 0 (off) to 1000.");
        return db.tx({
            if (project.length)
            {
                auto row = db.get("SELECT id,slug FROM projects WHERE slug=?", project.toLower.startsWith("p:") ? project[2 .. $] : project);
                if (!row.found) fail("No project " ~ project ~ ".");
                db.run("UPDATE projects SET rebase_behind_limit=?, updated_at=? WHERE id=?", limit, now(), row["id"].get!long);
                return Json(["project": Json("P:" ~ row["slug"].get!string), "behind_limit": limit.isNull ? Json("inherits company (" ~ behindLimit().to!string ~ ")") : Json(limit.get)]);
            }
            if (limit.isNull) db.run("DELETE FROM company_settings WHERE key='pr.rebase_behind_limit'");
            else db.run("INSERT INTO company_settings (key,value,updated_by,updated_at) VALUES ('pr.rebase_behind_limit',?,?,?) "
                ~ "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by, updated_at=excluded.updated_at", limit.get.to!string, by, now());
            return Json(["company": Json(true), "behind_limit": Json(behindLimit())]);
        });
    }
}

unittest
{
    import std.exception : collectExceptionMsg;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.company.projects : DefineProject;

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, manager: "manu")).id;
    company.projects.define(DefineProject(by: manu, slug: "store", name: Nullable!string("Store")));
    auto forge = company.forgeAccounts;
    assert(forge.view()["connection"]["state"] == "disconnected" && forge.view()["accounts"].length == 0 && !forge.anyReady(0));

    // Only a manager stages an account, by a reference and never a credential, with sound repositories.
    auto app = Connection(installation: "77", credentialRef: "broker:acme/1", repositories: [Repository("Acme/App", "501", "main")]);
    assert(collectExceptionMsg(forge.stage(ada, app)) == "Only a manager or human can change forge configuration.");
    auto bad = app;
    bad.credentialRef = "ghp_abcdef";
    assert(collectExceptionMsg(forge.stage(manu, bad)) == "credential_ref names a credential the operator broker holds. Never pass the credential itself.");
    bad = app;
    bad.repositories = [Repository("acme", "501", "main")];
    assert(collectExceptionMsg(forge.stage(manu, bad)) == "Repository names must be owner/name.");
    bad.repositories = [Repository("acme/app", "501", "a..b")];
    assert(collectExceptionMsg(forge.stage(manu, bad)) == "Repositories need a valid base branch.");
    bad.repositories = [Repository("acme/app", "501", "main"), Repository("acme/APP", "502", "main")];
    assert(collectExceptionMsg(forge.stage(manu, bad)) == "A repository is listed twice.");
    auto staged = forge.stage(manu, app);
    assert(staged["connection"]["id"] == 1 && staged["connection"]["state"] == "staged" && staged["connection"]["generation"] == 1 && staged["connection"]["verified"] == false);
    assert(staged["repositories"][0]["name"] == "acme/app" && staged["connection"]["detail"] == "Awaiting broker verification." && staged["connection"]["github_login"].type == Json.Type.undefined);
    assert(forge.anyReady(0));

    // Staging it again needs the generation it was read at; two repositories may exchange names.
    app.expectedGeneration = 0;
    assert(collectExceptionMsg(forge.stage(manu, app)) == "The forge account changed. Reload and try again.");
    app.expectedGeneration = 1;
    app.repositories = [Repository("acme/app", "502", "main"), Repository("acme/old", "501", "trunk")];
    auto again = forge.stageVerified(manu, app, "9001");
    assert(again["connection"]["generation"] == 2 && again["connection"]["state"] == "ok" && again["connection"]["verified"] == true && again["repositories"].length == 2);
    assert(again["repositories"][0]["id"] == "502" && again["repositories"][1]["base"] == "trunk");
    app.expectedGeneration.nullify();
    assert(collectExceptionMsg(forge.stage(manu, app)) == "Reconnect a verified account through Connect GitHub.");

    // A project links an approved repository; the same link again changes nothing, and a null base removes it.
    assert(collectExceptionMsg(forge.link(manu, ProjectLink("P:nope", 1, "502", Nullable!string("main")))) == "No such project.");
    assert(collectExceptionMsg(forge.link(manu, ProjectLink("P:store", 1, "999", Nullable!string("main")))) == "Select an approved repository on this account.");
    auto linked = forge.link(manu, ProjectLink("P:store", 1, "502", Nullable!string("main")));
    assert(linked.length == 1 && linked[0]["name"] == "acme/app" && linked[0]["access"] == "read_write" && linked[0]["clone_state"] == "pending");
    const store = company.projects.get("store").id;
    long revision() => company.db.get("SELECT revision FROM forge_project_revisions WHERE project_id=?", store)["revision"].get!long;
    assert(revision == 1);
    forge.link(manu, ProjectLink("store", 1, "502", Nullable!string("main")));
    assert(revision == 1);
    assert(forge.link(manu, ProjectLink("store", 1, "502", Nullable!string("main"), Nullable!ForgeAccess(ForgeAccess.readOnly)))[0]["access"] == "read_only" && revision == 2);
    assert(collectExceptionMsg(forge.requireWritableLink(store, "502")) == "P:store links this repository read-only. A manager allows writes under Projects → Forge repositories.");
    assert(collectExceptionMsg(forge.requireWritable(1)) == "The forge account for this repository is read-only. A human manager allows writes in Company Settings → Forge accounts.");
    assert(collectExceptionMsg(forge.setAccess(manu, 1, 2, ForgeAccess.readWrite)) == "GitHub App accounts are read-only. Connect a GitHub token to allow pushes and PR changes.");
    assert(forge.view()["repositories"][0]["projects"][0]["project"] == "P:store");

    // Required checks belong to a repository, the gate to a project.
    assert(collectExceptionMsg(forge.setCiPolicy(manu, CiPolicy(repository: Nullable!string("acme/app")))) == "Give repository and checks together.");
    assert(collectExceptionMsg(forge.setCiPolicy(manu, CiPolicy())) == "Nothing to change.");
    auto policy = forge.setCiPolicy(manu, CiPolicy(repository: Nullable!string("Acme/App"), checks: Nullable!(RequiredCheck[])([RequiredCheck(" test ", "github-actions")]),
        project: Nullable!string("P:store"), gate: Nullable!bool(true)));
    assert(policy["repositories"][0]["required_checks"][0]["name"] == "test" && policy["ci_gate"]["projects"][0] == "P:store" && policy["connection"]["generation"] == 3);
    assert(forge.requiredChecks(1, "502") == [RequiredCheck("test", "github-actions")]);
    assert(forge.setCiPolicy(manu, CiPolicy(project: Nullable!string("store"), gate: Nullable!bool(false)))["ci_gate"]["projects"].length == 0);

    // A token account carries whose it is, and a human manager may let it write.
    auto token = forge.connectToken(manu, Connection(installation: "user:42", credentialRef: "github-pat:abc"), TokenOwner("42", "octo", Nullable!string("laptop")));
    assert(token["connection"]["id"] == 2 && token["connection"]["github_login"] == "octo" && token["connection"]["access"] == "read_only" && token["accounts"].length == 2);
    assert(forge.setAccess(manu, 2, 1, ForgeAccess.readWrite)["connection"]["access"] == "read_write");
    forge.requireWritable(2);
    assert(collectExceptionMsg(forge.disconnect(manu, 2)) == "Disconnect GitHub token accounts in Company Settings.");

    // Disconnecting keeps the links.
    auto gone = forge.disconnect(manu, 1);
    assert(gone["connection"]["state"] == "disconnected" && gone["connection"]["detail"] == "Disconnected by a manager." && forge.links(store).length == 1);
    assert(collectExceptionMsg(forge.requireWritable(1)) == "The forge account for this repository is not connected. A manager reconnects it in Company Settings.");
    forge.link(manu, ProjectLink("store", 1, "502", Nullable!string.init));
    assert(forge.links(store).length == 0);

    // How far behind a pull request may fall: the company's value, or a project's own.
    assert(forge.behindLimit == 5 && forge.setBehindLimit(manu, Nullable!long(9))["behind_limit"] == 9);
    assert(forge.setBehindLimit(manu, Nullable!long.init, "P:store")["behind_limit"] == "inherits company (9)");
    assert(forge.setBehindLimit(manu, Nullable!long(0), "store")["project"] == "P:store" && forge.setBehindLimit(manu, Nullable!long.init)["behind_limit"] == 5);
    assert(collectExceptionMsg(forge.setBehindLimit(ada, Nullable!long(1))) == "Only a manager or human can set PR policy.");
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, rmdirRecurse, tempDir;
    import std.path : buildPath;

    import headcount.company : testCompany;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire;
    import headcount.forge.http : Answer, Ask, TestWire;
    import headcount.forge.tokens : newTokenRef;

    const root = buildPath(tempDir, "headcount-forge-reach-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    auto company = testCompany();
    scope (exit) company.close();
    company.db.context = new CompanyContext(buildPath(root, "company"), "main");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    auto forge = company.forgeAccounts;
    forge.tokens = new TokenStore(buildPath(root, "github-credentials"));
    auto wire = new TestWire;
    forge.wire = wire;

    // An account with a token kept for it, which lists one repository.
    const kept = newTokenRef();
    forge.tokens.put(company.context.id, kept, "ghp_kept");
    forge.connectToken(manu, Connection(installation: "user:42", credentialRef: kept, repositories: [Repository("acme/site", "42", "master")]), TokenOwner("42", "octo", Nullable!string.init));
    const account = company.db.get("SELECT id FROM forge_accounts WHERE credential_ref=?", kept)["id"].get!long;
    const generation = forge.generation(account);
    assert(generation > 0 && forge.generation(99) == 0);

    // It reads what it lists, and writes only once a manager allows it.
    assert(forge.token(account, "42") == "ghp_kept" && collectExceptionMsg(forge.token(account, "43")) == "The forge account no longer lists this repository.");
    assert(collectExceptionMsg(forge.token(account, "42", true)) == "The forge account for this repository is read-only. A human manager allows writes in Company Settings → Forge accounts.");
    assert(collectExceptionMsg(forge.token(99, "42")) == "The forge account for this repository is not connected. A manager reconnects it in Company Settings.");
    forge.setAccess(manu, account, generation, ForgeAccess.readWrite);
    const now_ = forge.generation(account);
    assert(forge.token(account, "42", true) == "ghp_kept");
    wire.answer = (Ask a) => Answer(200, null, `{"id":42,"full_name":"acme/renamed"}`);
    assert(forge.open(account, "42", true).name == "acme/renamed" && wire.asked[0].headers["Authorization"] == "Bearer ghp_kept");
    // A token that is gone is said to be.
    forge.tokens.drop(company.context.id, kept);
    assert(collectExceptionMsg(forge.token(account, "42")) == "Serve has no stored GitHub token for this account. Reconnect it in Company Settings.");

    // How the forge answered is the account's health: a limit pauses it until the time the forge gave, a refusal for a minute.
    assert(forge.canRead(account, now_, 1000) && !forge.canRead(account, now_ + 1, 1000));
    forge.health(account, now_, new ForgeRefused("limited", 403, 90_000), 1000);
    assert(!forge.canRead(account, now_, 89_999) && forge.canRead(account, now_, 90_000) && company.db.get("SELECT state FROM forge_accounts WHERE id=?", account)["state"] == "rate_limited");
    forge.health(account, now_, new ForgeRefused("no", 401), 100_000);
    assert(!forge.canRead(account, now_, 159_999) && forge.canRead(account, now_, 160_000) && company.db.get("SELECT detail FROM forge_accounts WHERE id=?", account)["detail"] == "GitHub refused access for this connection.");
    // What the forge refuses of a request says nothing of the account; a good answer clears it.
    forge.health(account, now_, new ForgeRefused("gone", 404), 100_000);
    assert(company.db.get("SELECT state FROM forge_accounts WHERE id=?", account)["state"] == "denied");
    forge.health(account, now_, null, 100_000);
    assert(forge.canRead(account, now_, 100_000) && company.db.get("SELECT state FROM forge_accounts WHERE id=?", account)["state"] == "ok");

    // A manager connects an account with a token of their own: the forge says whose it is and what it reaches, and the token is kept.
    string login = "octo";
    string repos = `[{"id":7,"full_name":"Acme/Site","default_branch":"master"}]`;
    wire.answer = (Ask a) => a.url.endsWith("/user") ? Answer(200, null, `{"id":77,"login":"` ~ login ~ `"}`) : Answer(200, null, repos);
    bool allowed = true;
    bool authorized() => allowed;
    enum TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    assert(collectExceptionMsg(forge.connectWith(manu, TokenGiven("not a token"), &authorized)) == TOKEN_WANTED);
    assert(collectExceptionMsg(forge.connectWith(manu, TokenGiven(TOKEN, "mine ghp_x"), &authorized)) == "The account label must not contain a token.");
    assert(collectExceptionMsg(forge.connectWith(manu, TokenGiven(TOKEN, null, Nullable!long(account), Nullable!long(99)), &authorized)) == "The GitHub token account changed. Reload and try again.");
    allowed = false;
    assert(collectExceptionMsg(forge.connectWith(manu, TokenGiven(TOKEN), &authorized)) == "The browser authorization changed. Reload and try again.");
    allowed = true;
    auto made = forge.connectWith(manu, TokenGiven(" " ~ TOKEN ~ " ", " Work "), &authorized)["connection"];
    const mine = made["id"].get!long;
    assert(made["provider"] == GITHUB_PAT && made["github_login"] == "octo" && made["label"] == "Work" && made["verified"] == true && made["state"] == "ok"
        && made["repositories"].length == 1 && made["repositories"][0]["name"] == "acme/site" && forge.token(mine, "7") == TOKEN);
    const firstRef = company.db.get("SELECT credential_ref FROM forge_accounts WHERE id=?", mine)["credential_ref"].get!string;

    // Reading again takes what the token reaches now, and keeps the label.
    repos = `[{"id":7,"full_name":"acme/site","default_branch":"main"},{"id":8,"full_name":"acme/docs","default_branch":"main"}]`;
    login = "octo-renamed";
    assert(collectExceptionMsg(forge.refreshToken(manu, mine, 9, &authorized)) == "The GitHub token account changed. Reload and try again.");
    auto again = forge.refreshToken(manu, mine, made["generation"].get!long, &authorized)["connection"];
    assert(again["repositories"].length == 2 && again["github_login"] == "octo-renamed" && again["label"] == "Work" && again["generation"] == made["generation"].get!long + 1);

    // Another token of the same person replaces the one kept; someone else's is refused, and the one kept stays.
    enum OTHER = "ghp_zyxwvutsrqponmlkjihgfedcba9876543210";
    wire.answer = (Ask a) => a.url.endsWith("/user") ? Answer(200, null, `{"id":78,"login":"other"}`) : Answer(200, null, repos);
    assert(collectExceptionMsg(forge.connectWith(manu, TokenGiven(OTHER, null, Nullable!long(mine), Nullable!long(again["generation"].get!long)), &authorized))
        == "Use a token for the GitHub user who owns this account.");
    assert(forge.token(mine, "7") == TOKEN);
    wire.answer = (Ask a) => a.url.endsWith("/user") ? Answer(200, null, `{"id":77,"login":"octo"}`) : Answer(200, null, repos);
    auto replaced = forge.connectWith(manu, TokenGiven(OTHER, null, Nullable!long(mine), Nullable!long(again["generation"].get!long)), &authorized)["connection"];
    assert(forge.token(mine, "8") == OTHER && forge.tokens.read(company.context.id, firstRef).isNull && replaced["label"].type == Json.Type.null_);

    // Disconnecting forgets the token.
    const lastRef = company.db.get("SELECT credential_ref FROM forge_accounts WHERE id=?", mine)["credential_ref"].get!string;
    assert(forge.disconnectToken(manu, mine, replaced["generation"].get!long)["connection"]["state"] == "disconnected" && forge.tokens.read(company.context.id, lastRef).isNull);
    assert(collectExceptionMsg(forge.refreshToken(manu, mine, replaced["generation"].get!long + 1, &authorized)) == "Reconnect this account to refresh its repositories.");
}

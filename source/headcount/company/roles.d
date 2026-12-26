/**
 * Roles: defining and copying them, the accounts and models a role's workers may run on, and the extra folders
 * a role grants its sessions. Who sits in a role is the org's business.
 */
module headcount.company.roles;

import std.algorithm : any, canFind, filter, map, max;
import std.array : array, join;
import std.conv : to;
import std.regex : ctRegex, matchFirst;
import std.string : strip;
import std.typecons : Nullable;

import vibe.data.json : serializeToJsonString;

import headcount.agent : Access, Account, Shell;
import headcount.company : Company;
import headcount.company.context : realPath;
import headcount.company.events : Emit;
import headcount.company.types;
import headcount.db : DB, found, isSafeInteger, now;

/// A role to create or change. A null leaves that part of an existing role as it is.
struct DefineRole
{
    string slug;
    Nullable!string title, description, role_prompt;
    Nullable!string reports_to; /// a role slug; empty for none
    Nullable!PositionKind kind;
    Nullable!string model; /// empty for none
    Nullable!bool can_manage;
    Nullable!string account; /// an account name; empty for none
    Nullable!(string[]) expertise;
    Nullable!(string[]) worker_models;
    Nullable!(PairChoice[]) worker_model_pairs;
    Change!bool network; /// reset returns the role to the default, which is on
    Change!CodexSandbox codex_sandbox;
    Change!ExhaustionMigration exhaustion_migration; /// reset returns the role to the default, which is off
    Nullable!bool cross_company_send;
    Nullable!string project; /// a project slug; empty makes the role company-wide
    Nullable!string expected; /// the `Roles.modelsVersion` it was read with, empty for no such role; anything else there refuses the change
}

/// An account and model a role's fresh workers may be given, as a caller names it.
struct PairChoice
{
    AccountId account_id;
    string model; /// empty for the account's own default, on a pair that is already saved
    Change!string effort; /// left alone, a saved pair keeps its effort
}

/// What a role's workers may run on, read as one list whichever way the role stores it.
struct ModelChoices
{
    WorkerModelPair[] pairs;
    string[] models;
}

/// Which of a role's grants the caller may pass on to a copy.
struct Grants
{
    bool shellAccess, folders;
}

/// What copying a role produced, and which grants were left behind.
struct ClonedRole
{
    string position, title, cloned_from;
    bool shell_access_reset;
    long folders_not_copied;
}

/// A folder a role grants its sessions beyond their own home.
struct RoleFolder
{
    long id;
    string path;
}

enum MAX_FOLDERS = 64, MAX_WORKER_MODELS = 50;

/// The host's default for how far a session's shell may reach, where a role does not say.
CodexSandbox hostCodexSandbox()
{
    import std.process : environment;

    const value = environment.get("HARNESS_CODEX_SANDBOX", "");
    if (!value.length || value == "confined") return CodexSandbox.confined;
    if (value == "full") return CodexSandbox.full;
    throw new Exception("HARNESS_CODEX_SANDBOX must be confined or full");
}

/// What a staff member's sessions may reach: each setting is their own, or their role's where they have none.
Access accessOf(const Staff who, const Nullable!Position role)
{
    import std.process : environment;

    Access may;
    may.own = !who.network.isNull;
    if (may.own) may.network = who.network.get != 0;
    else if (!role.isNull && !role.get.network.isNull) may.network = role.get.network.get != 0;
    may.shell = Shell(!who.codex_sandbox.isNull || role.isNull ? who.codex_sandbox : role.get.codex_sandbox, hostCodexSandbox(),
        environment.get("HARNESS_CODEX_NETWORK", "") != "off");
    return may;
}

/**
 * Folders as they are granted: each an absolute path to an existing directory, resolved through links and
 * listed once.
 */
string[] grantedFolders(const string[] paths)
{
    import std.file : isDir;
    import std.path : isAbsolute;

    if (paths.length > MAX_FOLDERS) fail("Worker workdirs must be an array of at most 64 absolute directory paths.");
    string[] folders;
    foreach (path; paths)
    {
        if (!path.isAbsolute || !path.matchFirst(ctRegex!`[\x00-\x1f]`).empty) fail("Worker workdirs must contain absolute directory paths.");
        string actual;
        try
        {
            actual = realPath(path);
            if (!actual.isDir) actual = null;
        }
        catch (Exception) actual = null;
        if (actual is null) fail("Configured worker directory is unavailable: " ~ path);
        if (!folders.canFind(actual)) folders ~= actual;
    }
    return folders;
}

final class Roles
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /**
     * Create a role or change one. A role fixes its workers' account and model, or offers a choice of them, not
     * both. A removed role's slug is free again: defining it makes a new role.
     */
    Position define(DefineRole p)
    {
        return db.tx({
            auto existing = db.one!Position("SELECT * FROM positions WHERE slug=? AND deleted_at IS NULL", p.slug);
            if (!p.expected.isNull) checkUnchanged(p.slug, existing, p.expected.get);
            auto role = existing.get(Position.init);
            if (existing.isNull)
            {
                if (!p.title.get("").length) fail("A new position needs a title");
                role.slug = slugify(p.slug);
            }
            role.title = p.title.get(role.title);
            role.description = p.description.get(role.description);
            role.role_prompt = p.role_prompt.get(role.role_prompt);
            role.kind = p.kind.get(role.kind);
            role.can_manage = p.can_manage.get(role.can_manage);
            if (!p.reports_to.isNull) role.reports_to = p.reports_to.get.length ? Nullable!PositionId(company.org.position(p.reports_to.get).id) : Nullable!PositionId.init;
            if (!p.model.isNull) role.model = p.model.get.length ? p.model : Nullable!string.init;
            if (!p.account.isNull) role.account_id = p.account.get.length ? Nullable!AccountId(company.accounts.usable(p.account.get).id) : Nullable!AccountId.init;
            if (!p.project.isNull) role.project_id = p.project.get.length ? Nullable!ProjectId(projectChoice(p.project.get, role.project_id)) : Nullable!ProjectId.init;

            const models = suitableModels(p.worker_models.isNull ? role.workerModels : p.worker_models.get);
            if (models.length && (!role.account_id.isNull || role.model.get("").length)) fail("Clear the fixed role account and model to use suitable models");
            role.worker_models = models.length ? Nullable!string(serializeToJsonString(models)) : Nullable!string.init;
            // The pairs a caller sends are checked against everything the role offered before, so an entry the caller did not touch stays valid.
            if (!p.worker_model_pairs.isNull)
                role.worker_model_pairs = serializeToJsonString(checkedPairs(p.worker_model_pairs.get, choices(existing).pairs));

            if (p.network.given) role.network = p.network.value.isNull ? Nullable!long.init : Nullable!long(p.network.value.get ? 1 : 0);
            if (p.codex_sandbox.given) role.codex_sandbox = p.codex_sandbox.value;
            if (p.exhaustion_migration.given)
                role.exhaustion_migration = p.exhaustion_migration.value.get(ExhaustionMigration.off) == ExhaustionMigration.off
                    ? Nullable!ExhaustionMigration.init : p.exhaustion_migration.value;
            if (!p.cross_company_send.isNull) role.cross_company_send = p.cross_company_send.get;

            if (existing.isNull)
                role.id = PositionId(db.insert(`INSERT INTO positions (slug,title,description,role_prompt,reports_to,kind,model,can_manage,account_id,worker_models,
                    worker_model_pairs,network,codex_sandbox,exhaustion_migration,cross_company_send,project_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                    role.slug, role.title, role.description, role.role_prompt, role.reports_to, role.kind, role.model, role.can_manage, role.account_id,
                    role.worker_models, role.worker_model_pairs, role.network, role.codex_sandbox, role.exhaustion_migration, role.cross_company_send, role.project_id, now()));
            else
                db.run(`UPDATE positions SET title=?, description=?, role_prompt=?, reports_to=?, kind=?, model=?, can_manage=?, account_id=?, worker_models=?,
                    worker_model_pairs=?, network=?, codex_sandbox=?, exhaustion_migration=?, cross_company_send=?, project_id=? WHERE id=?`,
                    role.title, role.description, role.role_prompt, role.reports_to, role.kind, role.model, role.can_manage, role.account_id,
                    role.worker_models, role.worker_model_pairs, role.network, role.codex_sandbox, role.exhaustion_migration, role.cross_company_send, role.project_id, role.id);
            if (!p.expertise.isNull) company.tags.set(company.refer(role.id), p.expertise.get);
            return company.org.position(role.id);
        });
    }

    /**
     * The token a caller sends back when changing a role, to show which choice of accounts and models it read. It is
     * made from the values themselves, so whatever changes them changes it. An account's name is left out: a new
     * name is no other choice. The role's own ID is in, so a role made again under the same slug is another one.
     */
    static string modelsVersion(const Position role)
    {
        import std.digest.sha : LetterCase, sha256Of, toHexString;

        auto pairs = role.workerPairs;
        foreach (ref pair; pairs) pair.account = null;
        const text = [serializeToJsonString(role.id), serializeToJsonString(role.account_id), serializeToJsonString(role.model.get("")),
            serializeToJsonString(role.workerModels), serializeToJsonString(pairs)].join(",");
        return toHexString!(LetterCase.lower)(sha256Of(text))[0 .. 32].idup;
    }

    private void checkUnchanged(string slug, Nullable!Position there, string expected)
    {
        if (!expected.length)
        {
            // A new role gets its slug tidied, so that is the name that must be free.
            const taken = there.isNull ? slugify(slug) : slug;
            if (!there.isNull || db.get("SELECT 1 FROM positions WHERE slug=? AND deleted_at IS NULL", taken).found)
                throw new ChangedMeanwhile(`There is a role "` ~ taken ~ `" already.`);
        }
        // The role checked here must be the one that is changed, so only its exact slug will do.
        else if (there.isNull) throw new ChangedMeanwhile(`There is no role "` ~ slug ~ `" now.`);
        else if (modelsVersion(there.get) != expected)
            throw new ChangedMeanwhile(`The accounts or models of the role "` ~ slug ~ `" were changed after they were read.`);
    }

    // A project chosen for a role. A complete one may stay bound but cannot be newly chosen; a paused one is fine.
    private ProjectId projectChoice(string reference, Nullable!ProjectId current)
    {
        const project = company.projects.get(reference);
        if (project.status == ProjectStatus.complete && project.id != current.get(ProjectId.init))
            fail("P:" ~ project.slug ~ ` is complete; choose an active or paused project, or "" for company-wide`);
        return project.id;
    }

    private static string[] suitableModels(const string[] models)
    {
        if (models.length > MAX_WORKER_MODELS || models.any!(m => !m.strip.length || m.length > 200)) fail("worker_models must contain up to 50 nonempty model IDs");
        string[] unique;
        foreach (m; models)
            if (!unique.canFind(m.strip)) unique ~= m.strip;
        return unique;
    }

    /**
     * What a role's workers may run on. A role that still fixes one account and model is read as offering that
     * pair, and one that fixes only a model as offering that model, so every role reads as the same kind of list.
     */
    ModelChoices choices(Nullable!Position role)
    {
        if (role.isNull) return ModelChoices.init;
        auto c = ModelChoices(role.get.workerPairs, role.get.workerModels);
        const fixed = role.get.model.get("");
        if (!role.get.account_id.isNull)
        {
            const id = role.get.account_id.get;
            if (!c.pairs.any!(p => p.account_id == id && p.model == fixed)) c.pairs ~= WorkerModelPair(id, company.accounts.get(id).name, fixed);
        }
        else if (fixed.length && !c.models.canFind(fixed)) c.models ~= fixed;
        return c;
    }

    // A pair already saved is kept as it was, with a new effort when one is given. A new pair must name an enabled
    // account and a model that account lists, and any effort must be one the model reports.
    private WorkerModelPair[] checkedPairs(const PairChoice[] input, WorkerModelPair[] previous)
    {
        if (input.length > max(MAX_WORKER_MODELS, previous.length)) fail("worker_model_pairs must contain up to 50 account/model pairs");
        WorkerModelPair[] pairs;
        foreach (choice; input)
        {
            if (!isSafeInteger(choice.account_id.value) || choice.account_id.value < 1 || choice.model.length > 200)
                fail("Each worker_model_pairs entry needs an account ID and a nonempty model ID");
            if (pairs.any!(p => p.account_id == choice.account_id && p.model == choice.model)) continue;
            auto saved = previous.filter!(p => p.account_id == choice.account_id && p.model == choice.model).array;
            WorkerModelPair pair;
            if (saved.length)
            {
                pair = saved[0];
                if (choice.effort.given && choice.effort.value != pair.effort)
                {
                    const account = company.accounts.get(choice.account_id);
                    if (!choice.effort.value.isNull)
                        company.runtimes.checkEffort(Nullable!Account(account),
                            choice.model.length ? Nullable!string(choice.model) : company.accounts.defaultModel(account), choice.effort.value);
                    pair.effort = choice.effort.value;
                }
            }
            else
            {
                if (!choice.model.strip.length) fail("A new account/model pair needs a model ID");
                const account = company.accounts.usable(choice.account_id);
                const reading = company.accounts.usage(account);
                if (!company.accounts.offers(account, choice.model) || reading.isNull || !reading.get.lists(choice.model))
                    fail("Model " ~ choice.model ~ " is not listed for account " ~ account.name);
                company.runtimes.checkEffort(Nullable!Account(account), Nullable!string(choice.model), choice.effort.value);
                pair = WorkerModelPair(account.id, account.name, choice.model, choice.effort.value);
            }
            pairs ~= pair;
        }
        return pairs;
    }

    /**
     * Make a new role with another's whole configuration under a new slug and title: reporting line, kind,
     * project, prompt, responsibilities, review criteria, management rights, accounts and models, network, quota
     * handling and expertise. Its occupants and memories stay with the source. Shell access and extra folders are
     * grants: each is copied only when the caller may grant it, and the result says what was left behind.
     */
    ClonedRole clone(StaffId by, string source, string slug, string title, Grants may)
    {
        return db.tx({
            if (!company.org.canManage(company.org.staff(by))) fail("Your position does not carry management rights for this. Ask your manager.");
            const from = company.org.position(source);
            if (slug.matchFirst(ctRegex!(`[a-z0-9]`, "i")).empty) fail("The new role needs an ID.");
            if (!title.strip.length) fail("The new role needs a title.");
            const id = slugify(slug);
            if (db.get("SELECT 1 FROM positions WHERE slug=? AND deleted_at IS NULL", id).found) fail("Position " ~ id ~ " already exists.");
            if (!from.project_id.isNull)
            {
                const project = company.projects.get(from.project_id.get);
                if (project.status == ProjectStatus.complete)
                    fail("P:" ~ project.slug ~ " is complete, so a new role cannot join it. Move " ~ from.slug ~ " to an active project or company-wide first.");
            }
            const folders = this.folders(from.id);
            const copy = PositionId(db.insert(`INSERT INTO positions (slug,title,description,role_prompt,review_criteria,reports_to,kind,model,can_manage,account_id,worker_models,
                worker_model_pairs,network,codex_sandbox,exhaustion_migration,project_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                id, title.strip, from.description, from.role_prompt, from.review_criteria, from.reports_to, from.kind, from.model, from.can_manage, from.account_id,
                from.worker_models, from.worker_model_pairs, from.network, may.shellAccess ? from.codex_sandbox : Nullable!CodexSandbox.init,
                from.exhaustion_migration, from.project_id, now()));
            company.tags.set(company.refer(copy), company.tags.of(company.refer(from.id)));
            if (may.folders)
                foreach (i, folder; folders) db.run("INSERT INTO position_workdirs (position_id,path,sort_order) VALUES (?,?,?)", copy, folder.path, i);
            company.events.emit(Emit(type: "position.cloned", entity: company.refer(copy), actor: by,
                summary: "Created position " ~ id ~ " as a copy of " ~ from.slug ~ "."));
            return ClonedRole(id, title.strip, from.slug, !may.shellAccess && !from.codex_sandbox.isNull, may.folders ? 0 : folders.length);
        });
    }

    // ── extra folders ──

    /// What removing a role did.
    struct Removed
    {
        string position;
        bool already_deleted;
        string[] retired, closed_sessions;
    }

    /**
     * Remove a role and keep its history. A standing role must be vacant. A worker pool's occupants are
     * retired for good with it, provided the caller names exactly who they are, each sits nowhere else, and
     * none has work, word or a session that is not at rest. A role that others report to stays.
     */
    Removed remove(StaffId by, string slug, string[] expectedOccupants = null, PositionId expectedId = PositionId.init)
    {
        import std.regex : replaceFirst;
        import std.string : toLower;

        return db.tx({
            if (!company.org.canManage(company.org.staff(by))) fail("Your position does not carry management rights for this. Ask your manager.");
            // The live role, else the last one removed under this name, so that removing twice says so.
            auto found = db.one!Position("SELECT * FROM positions WHERE slug=? ORDER BY deleted_at IS NOT NULL, id DESC LIMIT 1", slug);
            if (found.isNull) fail("No such position: " ~ slug);
            const role = found.get;
            if (expectedId && expectedId != role.id) fail("This role has been replaced. Reload Roles before deleting it.");
            if (!role.deleted_at.isNull) return Removed(slug, true);

            const at = now();
            auto occupants = db.list!Staff("SELECT DISTINCT st.* FROM staff st JOIN seats s ON s.staff_id=st.id WHERE s.position_id=? AND (s.until IS NULL OR s.until>?) ORDER BY st.id",
                role.id, at);
            const handles = occupants.map!(s => s.handle).array;
            const expected = expectedOccupants.map!(h => h.replaceFirst(ctRegex!`^@`, "").toLower).array;
            if (handles.length != expected.length || handles.any!(h => !expected.canFind(h)))
                fail("Current occupants of " ~ slug ~ " differ from the expected list: " ~ (handles.length ? handles.map!(h => "@" ~ h).join(", ") : "(none)") ~ ".");
            if (role.kind != PositionKind.worker && occupants.length) fail("End all standing role seats before removing the role.");
            auto child = db.get("SELECT slug FROM positions WHERE reports_to=? AND deleted_at IS NULL", role.id);
            if (child.found) fail("Reassign the reporting line of " ~ child["slug"].get!string ~ " before removing " ~ slug ~ ".");

            Session[] ending;
            foreach (worker; occupants)
            {
                const at_ = "@" ~ worker.handle;
                if (worker.kind != StaffKind.agent || worker.id == by || company.org.seatsOf(worker.id).any!(seat => seat.id != role.id))
                    fail(at_ ~ " cannot be retired as an exclusive agent occupant of " ~ slug ~ ".");
                auto ticket = db.get(`SELECT t.id FROM tickets t WHERE t.status NOT IN ('done','cancelled') AND (t.assignee_id=? OR t.owner_id=? OR EXISTS (SELECT 1 FROM items i
                    WHERE i.owner_type='ticket' AND i.owner_id=t.id AND i.reviewer_id=? AND i.state='open'))`, worker.id, worker.id, worker.id);
                if (ticket.found) fail("Resolve " ~ at_ ~ "'s work on T-" ~ ticket["id"].get!long.to!string ~ " before retirement.");
                if (db.get("SELECT 1 FROM requests WHERE status='open' AND (asker_id=? OR to_id=?)", worker.id, worker.id).found
                        || db.get("SELECT 1 FROM notices WHERE staff_id=? AND delivered_at IS NULL", worker.id).found
                        || db.get("SELECT 1 FROM projects WHERE lead_id=?", worker.id).found
                        || db.get("SELECT 1 FROM staff WHERE manager_id=? AND status<>'retired'", worker.id).found)
                    fail("Resolve " ~ at_ ~ "'s pending work or responsibilities before retirement.");
                foreach (x; db.list!Session("SELECT * FROM sessions WHERE staff_id=? AND status IN ('idle','queued','running')", worker.id))
                {
                    if (!company.sessions.quiescent(x) || db.get("SELECT 1 FROM notices WHERE claimed_session=? AND delivered_at IS NULL", x.id).found
                            || (!x.ticket_id.isNull && db.get("SELECT 1 FROM tickets WHERE id=? AND status NOT IN ('done','cancelled')", x.ticket_id.get).found))
                        fail("S-" ~ x.id.to!string ~ " is not quiescent. Resolve its pending work before retiring " ~ at_ ~ ".");
                    ending ~= x;
                }
            }
            foreach (x; db.all("SELECT id FROM sessions WHERE position_id=? AND status IN ('idle','queued','running')", role.id))
                if (!ending.any!(e => e.id.value == x["id"].get!long)) fail("End the sessions still using " ~ slug ~ " before removing it.");

            foreach (x; ending) company.sessions.close(x.id, null, by);
            foreach (worker; occupants)
            {
                company.org.retire(worker.id);
                db.run("UPDATE staff SET admin_retired_at=? WHERE id=?", at, worker.id);
                company.events.emit(Emit(type: "staff.retired", entity: company.refer(worker.id), actor: by, summary: "@" ~ worker.handle ~ " retired during removal of " ~ slug ~ "."));
            }
            db.run("DELETE FROM position_workdirs WHERE position_id=?", role.id);
            db.run("UPDATE positions SET deleted_at=?, reports_to=NULL, can_manage=0, model=NULL, account_id=NULL, worker_models=NULL, worker_model_pairs=NULL WHERE id=?", at, role.id);
            company.events.emit(Emit(type: "position.deleted", entity: company.refer(role.id), actor: by, summary: "Removed position " ~ slug ~ "."));
            return Removed(slug, false, handles.map!(h => "@" ~ h).array, ending.map!(x => "S-" ~ x.id.to!string).array);
        });
    }

    /// The folders a role grants, in their saved order.
    RoleFolder[] folders(PositionId positionId)
    {
        return db.list!RoleFolder("SELECT id,path FROM position_workdirs WHERE position_id=? ORDER BY sort_order,id", positionId);
    }

    /// The token a caller sends back when saving a role's folders, to show which list it edited.
    static string foldersVersion(const RoleFolder[] folders)
    {
        return folders.map!(f => f.id.to!string).join(",");
    }

    /**
     * Replace a role's folders with an ordered list. A folder that stays keeps its identity, so sessions already
     * told of it are not told again, and stays editable even while its directory is offline; a new one must exist.
     * The save is refused when the list changed since the caller read it.
     */
    RoleFolder[] saveFolders(string slug, const string[] paths, string version_)
    {
        if (paths.length > MAX_FOLDERS) fail("Additional folders must be a list of up to 64 absolute directory paths.");
        return db.tx({
            const id = company.org.position(slug).id;
            const current = folders(id);
            if (version_ != foldersVersion(current)) fail("The folder list changed. Reload Roles before saving.");
            string[] wanted;
            foreach (path; paths)
            {
                const folder = current.any!(f => f.path == path) ? path : grantedFolders([path])[0];
                if (!wanted.canFind(folder)) wanted ~= folder;
            }
            foreach (f; current)
                if (!wanted.canFind(f.path)) db.run("DELETE FROM position_workdirs WHERE id=?", f.id);
            foreach (i, path; wanted)
            {
                auto kept = current.filter!(f => f.path == path).array;
                if (kept.length) db.run("UPDATE position_workdirs SET sort_order=? WHERE id=? AND sort_order<>?", i, kept[0].id, i);
                else db.run("INSERT INTO position_workdirs (position_id,path,sort_order) VALUES (?,?,?)", id, path, i);
            }
            return folders(id);
        });
    }
}

unittest
{
    import std.array : replace;
    import std.exception : collectException, collectExceptionMsg;
    import std.file : mkdirRecurse, rmdirRecurse, tempDir;
    import std.path : buildPath;
    import std.string : startsWith;

    import vibe.data.json : deserializeJson, parseJsonString;

    import headcount.agent : UsageReading;
    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.company.projects : DefineProject;

    alias S = Nullable!string;
    auto company = testCompany();
    scope (exit) company.db.close();
    company.runtimes.hostModels = null;
    company.accounts.hostAccount = null;
    company.accounts.registerMachineSignIns();
    const claude = company.accounts.get("claude");
    company.accounts.setUsage(claude.id, deserializeJson!UsageReading(parseJsonString(`{"ok":true,"checked_at":"` ~ now() ~ `",
        "models":[{"id":"opus-5","default":true,"effort_levels":["low","high"]},{"id":"haiku-5"}]}`)));
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    company.projects.define(DefineProject(by: manu, slug: "server", name: S("Server")));

    // A new role needs a title; later changes keep what they do not name.
    assert(collectExceptionMsg(company.roles.define(DefineRole(slug: "Lead"))) == "A new position needs a title");
    auto lead = company.roles.define(DefineRole(slug: "Lead", title: S("Lead"), can_manage: Nullable!bool(true), expertise: Nullable!(string[])(["Planning"])));
    assert(lead.slug == "lead" && lead.kind == PositionKind.standing && lead.can_manage && company.tags.of(company.refer(lead.id)) == ["planning"]);
    auto coder = company.roles.define(DefineRole(slug: "coder", title: S("Coder"), kind: Nullable!PositionKind(PositionKind.worker), reports_to: S("lead"),
        project: S("P:server"), account: S("claude"), model: S("opus-5"), network: Change!bool.set(false),
        codex_sandbox: Change!CodexSandbox.set(CodexSandbox.full), exhaustion_migration: Change!ExhaustionMigration.set(ExhaustionMigration.swap)));
    assert(coder.reports_to.get == lead.id && coder.project_id.get == ProjectId(1) && coder.account_id.get == claude.id && coder.network.get == 0
        && coder.codex_sandbox.get == CodexSandbox.full && coder.exhaustion_migration.get == ExhaustionMigration.swap);
    coder = company.roles.define(DefineRole(slug: "coder", description: S("Writes code"), network: Change!bool.reset,
        exhaustion_migration: Change!ExhaustionMigration.set(ExhaustionMigration.off)));
    assert(coder.title == "Coder" && coder.description == "Writes code" && coder.model.get == "opus-5" && coder.network.isNull
        && coder.exhaustion_migration.isNull && coder.codex_sandbox.get == CodexSandbox.full);

    // A fixed account and model read as one offered pair; a role offers suitable models only once they are cleared.
    auto offered = company.roles.choices(Nullable!Position(coder));
    assert(offered.pairs == [WorkerModelPair(claude.id, "claude", "opus-5")] && offered.models.length == 0);
    assert(collectExceptionMsg(company.roles.define(DefineRole(slug: "coder", worker_models: Nullable!(string[])(["opus-5"]))))
        == "Clear the fixed role account and model to use suitable models");
    coder = company.roles.define(DefineRole(slug: "coder", account: S(""), model: S(""), worker_models: Nullable!(string[])([" opus-5 ", "opus-5", "haiku-5"])));
    assert(coder.account_id.isNull && coder.model.isNull && coder.workerModels == ["opus-5", "haiku-5"]);
    assert(collectExceptionMsg(company.roles.define(DefineRole(slug: "coder", worker_models: Nullable!(string[])([" "])))) == "worker_models must contain up to 50 nonempty model IDs");

    // A new pair must name a listed model and a reported effort; a saved one keeps its effort unless told otherwise.
    Nullable!(PairChoice[]) pairs(PairChoice[] list...) => Nullable!(PairChoice[])(list.dup);
    assert(collectExceptionMsg(company.roles.define(DefineRole(slug: "coder", worker_model_pairs: pairs(PairChoice(claude.id, "gpt-5.5")))))
        == "Model gpt-5.5 is not listed for account claude");
    assert(collectExceptionMsg(company.roles.define(DefineRole(slug: "coder", worker_model_pairs: pairs(PairChoice(claude.id, "haiku-5", Change!string.set("low"))))))
        == `Effort "low" is not reported for haiku-5 on claude.`);
    assert(collectExceptionMsg(company.roles.define(DefineRole(slug: "coder", worker_model_pairs: pairs(PairChoice(claude.id, ""))))) == "A new account/model pair needs a model ID");
    coder = company.roles.define(DefineRole(slug: "coder", worker_model_pairs: pairs(PairChoice(claude.id, "opus-5", Change!string.set("low")), PairChoice(claude.id, "opus-5"))));
    assert(coder.workerPairs == [WorkerModelPair(claude.id, "claude", "opus-5", S("low"))]);
    coder = company.roles.define(DefineRole(slug: "coder", worker_model_pairs: pairs(PairChoice(claude.id, "opus-5"), PairChoice(claude.id, "haiku-5"))));
    assert(coder.workerPairs.length == 2 && coder.workerPairs[0].effort.get == "low" && coder.workerPairs[1].effort.isNull);
    coder = company.roles.define(DefineRole(slug: "coder", worker_model_pairs: pairs(PairChoice(claude.id, "opus-5", Change!string.reset))));
    assert(coder.workerPairs.length == 1 && coder.workerPairs[0].effort.isNull);

    // A change that says which models it read is refused whole once they are others, whoever changed them and however.
    string read() => Roles.modelsVersion(company.org.position("coder"));
    string refused(DefineRole p) => collectException!ChangedMeanwhile(company.roles.define(p)).msg;
    enum CHANGED = `The accounts or models of the role "coder" were changed after they were read.`;
    auto before = read();
    company.db.run("UPDATE accounts SET name='claude-main' WHERE id=?", claude.id);
    company.db.run("UPDATE positions SET worker_model_pairs=replace(worker_model_pairs, '\"claude\"', '\"claude-main\"') WHERE id=?", coder.id);
    assert(company.org.position("coder").workerPairs[0].account == "claude-main" && read() == before);
    company.db.run("UPDATE accounts SET name='claude' WHERE id=?", claude.id);
    company.roles.define(DefineRole(slug: "coder", description: S("Writes D"), worker_model_pairs: pairs(PairChoice(claude.id, "opus-5")), expected: S(before)));
    assert(company.org.position("coder").description == "Writes D" && read() == before);
    foreach (change; ["worker_models='[\"haiku-5\"]'", "account_id=1", "model='opus-5'", "worker_model_pairs=NULL",
            `worker_model_pairs='[{"account_id":1,"account":"claude","model":"opus-5","effort":"low"}]'`])
    {
        before = read();
        company.db.run("UPDATE positions SET " ~ change ~ " WHERE id=?", coder.id);
        assert(refused(DefineRole(slug: "coder", title: S("Mine"), expertise: Nullable!(string[])(["mine"]), expected: S(before))) == CHANGED, change);
        assert(company.org.position("coder").title == "Coder" && !company.tags.of(company.refer(coder.id)).length);
    }
    company.db.run("UPDATE positions SET account_id=NULL, model=NULL, worker_models=?, worker_model_pairs=? WHERE id=?", coder.worker_models, coder.worker_model_pairs, coder.id);

    // An empty version says there is no such role yet. A role made again under a freed slug is not the one that was read.
    assert(refused(DefineRole(slug: "coder", title: S("Mine"), expected: S(""))) == `There is a role "coder" already.`);
    assert(refused(DefineRole(slug: "Coder", title: S("Mine"), expected: S(""))) == `There is a role "coder" already.`);
    const roles = company.db.get("SELECT COUNT(*) n FROM positions")["n"].get!long;
    assert(refused(DefineRole(slug: "Coder", title: S("Mine"), expected: S(read()))) == `There is no role "Coder" now.`);
    assert(company.db.get("SELECT COUNT(*) n FROM positions")["n"].get!long == roles && company.org.position("coder").title == "Coder");
    const first = Roles.modelsVersion(company.roles.define(DefineRole(slug: "brief", title: S("Brief"), expected: S(""))));
    company.roles.remove(manu, "brief");
    assert(refused(DefineRole(slug: "brief", title: S("Mine"), expected: S(first))) == `There is no role "brief" now.`);
    company.roles.define(DefineRole(slug: "brief", title: S("Brief again"), expected: S("")));
    assert(refused(DefineRole(slug: "brief", title: S("Mine"), expected: S(first))) == CHANGED.replace("coder", "brief"));

    // A complete project cannot be newly chosen.
    company.db.run("UPDATE projects SET status='complete'");
    assert(company.roles.define(DefineRole(slug: "coder", project: S("server"))).project_id.get == ProjectId(1)); // already bound: stays
    assert(collectExceptionMsg(company.roles.define(DefineRole(slug: "lead", project: S("server"))))
        == `P:server is complete; choose an active or paused project, or "" for company-wide`);

    // Folders: new ones must exist; kept ones keep their identity and order follows the list; a stale list is refused.
    const base = buildPath(tempDir, "headcount-roles-test");
    mkdirRecurse(buildPath(base, "a"));
    mkdirRecurse(buildPath(base, "b"));
    scope (exit) rmdirRecurse(base);
    const a = realPath(buildPath(base, "a")), b = realPath(buildPath(base, "b"));
    assert(collectExceptionMsg(company.roles.saveFolders("coder", [buildPath(base, "missing")], "")).startsWith("Configured worker directory is unavailable: "));
    assert(collectExceptionMsg(company.roles.saveFolders("coder", ["relative"], "")) == "Worker workdirs must contain absolute directory paths.");
    auto saved = company.roles.saveFolders("coder", [a, b, a], "");
    assert(saved.map!(f => f.path).array == [a, b] && Roles.foldersVersion(saved) == "1,2");
    assert(collectExceptionMsg(company.roles.saveFolders("coder", [b], "")) == "The folder list changed. Reload Roles before saving.");
    saved = company.roles.saveFolders("coder", [b, a], "1,2");
    assert(saved == [RoleFolder(2, b), RoleFolder(1, a)]);
    assert(company.roles.saveFolders("coder", [b], "2,1") == [RoleFolder(2, b)]);

    // A copy takes the whole configuration; grants the caller cannot give are left behind and reported.
    assert(collectExceptionMsg(company.roles.clone(ada, "coder", "coder-2", "Coder 2", Grants(true, true)))
        == "Your position does not carry management rights for this. Ask your manager.");
    assert(collectExceptionMsg(company.roles.clone(manu, "coder", "coder-2", "Coder 2", Grants(true, true))).startsWith("P:server is complete, so a new role cannot join it."));
    company.db.run("UPDATE projects SET status='active'");
    assert(collectExceptionMsg(company.roles.clone(manu, "coder", "lead", "Lead", Grants(true, true))) == "Position lead already exists.");
    assert(collectExceptionMsg(company.roles.clone(manu, "coder", "--", "x", Grants(true, true))) == "The new role needs an ID.");
    company.tags.set(company.refer(coder.id), ["dlang"]);
    company.db.run(`UPDATE positions SET review_criteria='[{"id":"style","text":"x"}]' WHERE id=?`, coder.id);
    auto cloned = company.roles.clone(manu, "coder", "Coder Two", " Coder 2 ", Grants(false, false));
    assert(cloned == ClonedRole("coder-two", "Coder 2", "coder", true, 1));
    auto copy = company.org.position("coder-two");
    assert(copy.codex_sandbox.isNull && copy.reports_to.get == lead.id && copy.worker_model_pairs == coder.worker_model_pairs && copy.kind == PositionKind.worker
        && copy.review_criteria == `[{"id":"style","text":"x"}]` && company.tags.of(company.refer(copy.id)) == ["dlang"] && company.roles.folders(copy.id).length == 0);
    assert(company.roles.clone(manu, "coder", "coder-3", "Coder 3", Grants(true, true)) == ClonedRole("coder-3", "Coder 3", "coder", false, 0));
    assert(company.org.position("coder-3").codex_sandbox.get == CodexSandbox.full && company.roles.folders(company.org.position("coder-3").id).length == 1);
    assert(company.db.get("SELECT summary FROM events WHERE type='position.cloned' ORDER BY id DESC LIMIT 1")["summary"] == "Created position coder-3 as a copy of coder.");
}

/**
 * Code references: where the code for a ticket is, as its people declare it. A reference names a
 * repository or a local checkout, and a branch or a pull request.
 *
 * These are pointers for a reader to follow. Nothing here looks at the repository, so a reference is
 * never evidence that anything was merged.
 */
module headcount.company.coderefs;

import std.algorithm : canFind, endsWith, filter, map, startsWith;
import std.array : array, join, split;
import std.conv : to;
import std.regex : ctRegex, matchFirst;
import std.string : strip, toLower;
import std.typecons : Nullable;

import vibe.data.json : Json, serializeToJson;

import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.types;
import headcount.db : DB, now;

/// What a reference points at. It needs a repository or a checkout, and a branch or a pull request.
struct CodeTarget
{
    Nullable!string repo_url; /// HTTPS, without credentials, query or fragment
    Nullable!string local_path; /// an absolute path to a checkout
    Nullable!string branch, base_ref;
    Nullable!string pr_url; /// as `repo_url`
    Nullable!string title;

    /// How the reference is shown in a line of text: "[branch - #12]".
    string label() const
    {
        string[] parts;
        if (!branch.isNull) parts ~= branch.get;
        if (!pr_url.isNull)
        {
            auto pr = pr_url.get.matchFirst(ctRegex!`^https://github\.com/[^/]+/[^/]+/pull/([1-9]\d*)/?$`);
            parts ~= pr.empty ? pr_url.get : "#" ~ pr[1];
        }
        return "[" ~ parts.join(" - ") ~ "]";
    }

    /**
     * A link to the branch. GitHub's can be formed without looking at the repository; for any other
     * host this is the repository itself.
     */
    Nullable!string branchUrl() const
    {
        import std.uri : encodeComponent;

        if (repo_url.isNull || branch.isNull) return repo_url;
        auto repo = repo_url.get.matchFirst(ctRegex!`^https://github\.com/([^/]+)/([^/]+?)(\.git)?/?$`);
        if (repo.empty) return Nullable!string(repo_url.get);
        const name = branch.get.startsWith("refs/heads/") ? branch.get["refs/heads/".length .. $] : branch.get;
        return Nullable!string("https://github.com/" ~ repo[1] ~ "/" ~ repo[2] ~ "/tree/" ~ name.split("/").map!(s => encodeComponent(s)).join("/"));
    }

    /// The target with its texts trimmed and its URLs in one form. Throws when it does not say where the code is.
    CodeTarget checked() const
    {
        static Nullable!string text(Nullable!string raw, string field, size_t most)
        {
            const v = raw.get("").strip;
            if (!v.length) return Nullable!string.init;
            if (v.length > most || hasControl(v)) fail(field ~ " is too long or contains control characters.");
            return Nullable!string(v);
        }

        CodeTarget t = {repo_url: text(repo_url, "repo_url", 2048), local_path: text(local_path, "local_path", 1024), branch: text(branch, "branch", 1024),
            base_ref: text(base_ref, "base_ref", 1024), pr_url: text(pr_url, "pr_url", 2048), title: text(title, "title", 1024)};
        if (!t.repo_url.isNull) t.repo_url = plainHttps(t.repo_url.get);
        if (!t.pr_url.isNull) t.pr_url = plainHttps(t.pr_url.get);
        if (t.repo_url.isNull && t.local_path.isNull) fail("Give a repository URL or an absolute local checkout path.");
        if (!t.local_path.isNull && !isAbsolute(t.local_path.get)) fail("Local checkout path must be absolute.");
        if (t.branch.isNull && t.pr_url.isNull) fail("Give a branch or a PR URL.");
        return t;
    }
}

private bool hasControl(string v) => v.canFind!(c => c < 0x20 || c == 0x7f);

// Absolute on either kind of system: the path may name a checkout on a machine unlike this one.
private bool isAbsolute(string path)
{
    return path.startsWith("/") || path.startsWith(`\`) || !path.matchFirst(ctRegex!`^[A-Za-z]:[\\/]`).empty;
}

/**
 * An HTTPS URL that carries no secret: no user or password, no query and no fragment, which are where
 * tokens end up. Returned with its host in lower case and at least "/" for a path.
 */
string plainHttps(string value)
{
    enum REFUSED = "Use a credential-free HTTPS URL without query or fragment.";
    if (value.length > 2048 || hasControl(value) || value.canFind(' ') || value.canFind('\\')) fail("Use a credential-free HTTPS URL without whitespace.");
    if (value.matchFirst(ctRegex!`^[A-Za-z][A-Za-z0-9+.-]*:`).empty) fail("Use an absolute HTTPS URL.");
    // Scheme, host with an optional port, and a path: anything else, such as "user@", "?" or "#", does not match.
    auto m = value.matchFirst(ctRegex!`^[Hh][Tt][Tt][Pp][Ss]://([A-Za-z0-9.-]+(?::[0-9]{1,5})?)(/[^?#]*)?$`);
    if (m.empty) fail(REFUSED);
    const string host = m[1].toLower, path = m[2];
    return "https://" ~ host ~ (path.length ? path : "/");
}

/// A reference as stored.
struct CodeRef
{
    CodeRefId id;
    TicketId ticket_id;
    long version_; /// goes up with every edit, so an editor working from an old copy is told
    Nullable!string repo_url, local_path, branch, base_ref, pr_url, title;
    StaffId added_by;
    string added_at;
    StaffId updated_by;
    string updated_at;

    CodeTarget target() const => CodeTarget(repo_url, local_path, branch, base_ref, pr_url, title);

    /// The reference as a line of the ticket's text.
    string line() const
    {
        return "ref " ~ id.to!string ~ " v" ~ version_.to!string ~ " " ~ target.label ~ " — repository: " ~ repo_url.get("(local only)")
            ~ (local_path.isNull ? "" : "; checkout: " ~ local_path.get) ~ (pr_url.isNull ? "" : "; PR: " ~ pr_url.get)
            ~ (base_ref.isNull ? "" : "; base: " ~ base_ref.get) ~ (title.isNull ? "" : "; " ~ title.get);
    }
}

/// Fields of a reference to change; one left unset keeps what it has.
struct CodeTargetPatch
{
    Change!string repo_url, local_path, branch, base_ref, pr_url, title;
}

final class CodeRefs
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// The assignee, the owner and managers may edit a ticket's references.
    bool mayEdit(TicketId ticket, StaffId by)
    {
        const t = company.tickets.get(ticket);
        return (!t.assignee_id.isNull && t.assignee_id.get == by) || (!t.owner_id.isNull && t.owner_id.get == by) || company.org.canManage(company.org.staff(by));
    }

    CodeRef[] of(TicketId ticket)
    {
        company.tickets.get(ticket);
        return db.list!CodeRef("SELECT * FROM ticket_code_refs WHERE ticket_id=? ORDER BY id", ticket);
    }

    /// The references as a block of the ticket's text; empty when there are none.
    string text(TicketId ticket)
    {
        auto rows = of(ticket);
        return rows.length ? "Code references (declared pointers; not merge evidence):\n" ~ rows.map!(r => "  " ~ r.line).join("\n") : "";
    }

    CodeRef add(TicketId ticket, StaffId by, CodeTarget target)
    {
        return db.tx({
            editor(ticket, by);
            const t = target.checked, at = now();
            const id = CodeRefId(db.insert("INSERT INTO ticket_code_refs (ticket_id,repo_url,local_path,branch,base_ref,pr_url,title,added_by,added_at,updated_by,updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)", ticket, t.repo_url, t.local_path, t.branch, t.base_ref, t.pr_url, t.title, by, at, by, at));
            return changed(ticket, by, "added", one(ticket, id));
        });
    }

    /// Change a reference. `version` is the one the editor was shown.
    CodeRef update(TicketId ticket, StaffId by, CodeRefId id, long version_, CodeTargetPatch patch)
    {
        return db.tx({
            editor(ticket, by);
            const previous = one(ticket, id);
            if (previous.version_ != version_) fail("Code reference changed; reopen the editor before saving.");
            auto merged = previous.target;
            static foreach (field; ["repo_url", "local_path", "branch", "base_ref", "pr_url", "title"])
                if (mixin("patch." ~ field ~ ".given")) mixin("merged." ~ field ~ " = patch." ~ field ~ ".value;");
            const t = merged.checked;
            db.run("UPDATE ticket_code_refs SET repo_url=?,local_path=?,branch=?,base_ref=?,pr_url=?,title=?,version=version+1,updated_by=?,updated_at=? WHERE id=?",
                t.repo_url, t.local_path, t.branch, t.base_ref, t.pr_url, t.title, by, now(), id);
            return changed(ticket, by, "updated", one(ticket, id));
        });
    }

    string remove(TicketId ticket, StaffId by, CodeRefId id, long version_)
    {
        return db.tx({
            editor(ticket, by);
            const row = one(ticket, id);
            if (row.version_ != version_) fail("Code reference changed; reopen the editor before removing.");
            db.run("DELETE FROM ticket_code_refs WHERE id=? AND ticket_id=?", id, ticket);
            changed(ticket, by, "removed", row);
            return "Code reference removed";
        });
    }

    private void editor(TicketId ticket, StaffId by)
    {
        if (!mayEdit(ticket, by)) fail("Only the ticket assignee, owner or a manager may edit code references.");
    }

    private CodeRef one(TicketId ticket, CodeRefId id)
    {
        auto row = db.one!CodeRef("SELECT * FROM ticket_code_refs WHERE id=? AND ticket_id=?", id, ticket);
        if (row.isNull) fail("No such code reference on this ticket.");
        return row.get;
    }

    private CodeRef changed(TicketId ticket, StaffId by, string action, CodeRef row)
    {
        const t = company.tickets.get(ticket);
        company.tickets.log(ticket, by, "change", "Code reference " ~ row.id.to!string ~ " v" ~ row.version_.to!string ~ " " ~ action);
        auto payload = Json.emptyObject;
        payload["action"] = action;
        payload["reference"] = serializeToJson(row);
        company.events.emit(Emit(type: "ticket.code_ref", entity: company.refer(ticket), actor: by, notify: [t.assignee_id.get(StaffId.init)],
            project_id: t.project_id, tags: company.tags.of(company.refer(ticket)), payload: payload,
            summary: "T-" ~ ticket.to!string ~ " — @" ~ company.org.staff(by).handle ~ " " ~ action ~ " code reference " ~ row.id.to!string ~ " (declared pointer)"));
        return row;
    }
}

unittest
{
    import std.exception : collectExceptionMsg;

    alias S = Nullable!string;
    assert(plainHttps("https://GitHub.com/a/b") == "https://github.com/a/b" && plainHttps("https://example.org") == "https://example.org/");
    assert(collectExceptionMsg(plainHttps("http://github.com/a/b")) == "Use a credential-free HTTPS URL without query or fragment.");
    assert(collectExceptionMsg(plainHttps("github.com/a/b")) == "Use an absolute HTTPS URL.");
    assert(collectExceptionMsg(plainHttps("https://user:secret@github.com/a/b")) == "Use a credential-free HTTPS URL without query or fragment.");
    assert(collectExceptionMsg(plainHttps("https://github.com/a/b?token=x")) == "Use a credential-free HTTPS URL without query or fragment.");
    assert(collectExceptionMsg(plainHttps("https://github.com/a b")) == "Use a credential-free HTTPS URL without whitespace.");

    const pr = CodeTarget(repo_url: S("https://github.com/acme/app.git"), branch: S("refs/heads/fix/the thing"), pr_url: S("https://github.com/acme/app/pull/12"));
    assert(pr.label == "[refs/heads/fix/the thing - #12]" && pr.branchUrl.get == "https://github.com/acme/app/tree/fix/the%20thing");
    assert(CodeTarget(repo_url: S("https://git.example/x"), branch: S("b")).branchUrl.get == "https://git.example/x" && CodeTarget(local_path: S("/src"), branch: S("b")).branchUrl.isNull);
    assert(CodeTarget(pr_url: S("https://git.example/x/merge/3")).label == "[https://git.example/x/merge/3]");
    assert(collectExceptionMsg(CodeTarget(branch: S("b")).checked) == "Give a repository URL or an absolute local checkout path.");
    assert(collectExceptionMsg(CodeTarget(local_path: S("src"), branch: S("b")).checked) == "Local checkout path must be absolute.");
    assert(collectExceptionMsg(CodeTarget(local_path: S(`D:\src`)).checked) == "Give a branch or a PR URL.");
    assert(CodeTarget(local_path: S("  /src "), branch: S("b"), title: S(" ")).checked == CodeTarget(local_path: S("/src"), branch: S("b")));
}

unittest
{
    import std.exception : collectExceptionMsg;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;

    alias S = Nullable!string;
    auto company = testCompany();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id, bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent)).id;
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Fix it", assignee: "ada"));

    assert(collectExceptionMsg(company.codeRefs.add(ticket, bob, CodeTarget(local_path: S("/src"), branch: S("b")))) == "Only the ticket assignee, owner or a manager may edit code references.");
    const added = company.codeRefs.add(ticket, ada, CodeTarget(repo_url: S("https://github.com/acme/app"), branch: S("fix")));
    assert(added.version_ == 1 && added.added_by == ada && company.codeRefs.of(ticket) == [added] && company.codeRefs.mayEdit(ticket, manu) && !company.codeRefs.mayEdit(ticket, bob));
    assert(company.codeRefs.text(ticket) == "Code references (declared pointers; not merge evidence):\n  ref 1 v1 [fix] — repository: https://github.com/acme/app");

    CodeTargetPatch patch;
    patch.pr_url = Change!string.set("https://github.com/acme/app/pull/4");
    assert(collectExceptionMsg(company.codeRefs.update(ticket, ada, added.id, 7, patch)) == "Code reference changed; reopen the editor before saving.");
    const updated = company.codeRefs.update(ticket, manu, added.id, 1, patch);
    assert(updated.version_ == 2 && updated.branch.get == "fix" && updated.target.label == "[fix - #4]" && updated.updated_by == manu);
    CodeTargetPatch clear;
    clear.branch = Change!string.reset();
    clear.pr_url = Change!string.reset();
    assert(collectExceptionMsg(company.codeRefs.update(ticket, ada, added.id, 2, clear)) == "Give a branch or a PR URL.");

    const event = company.db.get("SELECT summary, payload FROM events WHERE type='ticket.code_ref' ORDER BY id DESC LIMIT 1");
    assert(event["summary"] == "T-1 — @manu updated code reference 1 (declared pointer)");
    assert(collectExceptionMsg(company.codeRefs.remove(ticket, ada, added.id, 1)) == "Code reference changed; reopen the editor before removing.");
    assert(company.codeRefs.remove(ticket, ada, added.id, 2) == "Code reference removed" && !company.codeRefs.of(ticket).length && company.codeRefs.text(ticket) == "");
    assert(collectExceptionMsg(company.codeRefs.remove(ticket, ada, added.id, 2)) == "No such code reference on this ticket.");
}

/**
 * Records about finishing a ticket's work: what was made for it, what is proposed to be done with that, and
 * what was observed of each step. They are records only. Nothing here touches a file, grants permission or
 * says that anything was carried out.
 *
 * Each record is kept as canonical JSON (keys in order, no spaces) with a hash of it, and is never changed:
 * a newer one names the one it follows, by id and hash, and is refused when that is no longer the latest. The
 * database checks the hash itself, through `finalisation_hash_v1`, so no writer can store a record that is
 * not canonical or does not hash to what it says.
 */
module headcount.company.finalisation;

import std.algorithm : all, any, canFind, map, sort, uniq;
import std.array : array, join;
import std.conv : to;
import std.traits : FieldNameTuple, hasUDA, OriginalType, Unqual;
import std.typecons : Nullable;

import vibe.data.json : deserializeJson, Json, parseJsonString;
import vibe.data.serialization : optional, OptionalAttribute;

import headcount.db : DB, found;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.types;
import headcount.rawjson : quoted;
import headcount.wire : nullable;

enum ArtifactState : string
{
    declared = "declared",
    operator_attested_metadata = "operator_attested_metadata",
    withdrawn = "withdrawn",
}

enum ArtifactKind : string
{
    repository = "repository",
    local_ref = "local_ref",
    helper = "helper",
    temporary = "temporary",
    session_home = "session_home",
    process = "process",
}

enum Disposition : string
{
    proposal = "proposal",
    withdrawal = "withdrawal",
}

enum ReviewStep : string
{
    ownership_review = "ownership_review",
    retention_review = "retention_review",
    merge_evidence_review = "merge_evidence_review",
    hold_review = "hold_review",
    proposed_cleanup_review = "proposed_cleanup_review",
}

enum Classification : string
{
    simulated = "simulated",
    blocked = "blocked",
    note = "note",
}

/// What kind of record.
enum Kind : string
{
    artifact = "artifact",
    plan = "plan",
    step = "step",
}

/// Names a record exactly: one with another hash under the same id is not it.
struct Token
{
    long id;
    string hash;
}

struct ArtifactToken
{
    long id;
    string hash;
    long version_;
}

struct CodeRefToken
{
    long id, version_;
}

/// Names a review round as it stood.
struct UnitToken
{
    long request_event_id;
    string source_id;
    @nullable Nullable!long result_event_id;
    @nullable Nullable!string superseded_at;
}

/// How an artifact is told apart. At least one part must be given.
struct Identity
{
    @optional Nullable!string path, ref_, root, git_dir, common_dir, resource_id;
}

struct ArtifactInput
{
    string request_key;
    @nullable Nullable!ArtifactToken predecessor;
    ArtifactState state;
    ArtifactKind kind;
    Identity identity;
    string[] evidence_refs;
    string reason;
}

struct PlanInput
{
    string request_key;
    @nullable Nullable!Token predecessor;
    Disposition disposition;
    UnitToken[] units;
    ArtifactToken[] artifacts;
    CodeRefToken[] code_refs;
    ReviewStep[] considered_actions;
    string[] evidence_refs;
    string reason;
}

struct StepInput
{
    static struct Previous
    {
        long attempt_no;
        string hash;
    }

    string request_key;
    Token plan;
    ArtifactToken artifact;
    ReviewStep step_name;
    @nullable Nullable!Previous previous;
    Classification classification;
    string[] evidence_refs;
    string reason;
}

// ── what is stored ──

private struct ArtifactPayload
{
    ArtifactState state;
    ArtifactKind kind;
    Identity identity;
    string[] evidence_refs;
    string reason;
    Nullable!long predecessor_id, series_root_id;
    long version_;
}

// A review round as a plan holds it.
private struct ReviewRecord
{
    long request_event_id, ticket_id, round, requester_id, reviewer_id, item_id;
    string source_id, packet_json;
    Nullable!string result_json;
    Nullable!long result_event_id;
    string created_at;
    Nullable!string submitted_at, superseded_at;
}

// An artifact record as a plan holds it: the whole row.
private struct ArtifactRecord
{
    long id;
    string company_id;
    long ticket_id;
    string mode, execution_authority, canonical_json, hash, request_key, request_hash;
    long recorded_by;
    string recorded_at;
    long metadata_event_id;
    Nullable!long series_root_id, predecessor_id;
    long version_;
    ArtifactState state;
    ArtifactKind kind;
}

// A code reference as a plan holds it: the whole row.
private struct RefRecord
{
    long id, ticket_id, version_;
    Nullable!string repo_url, local_path, branch, base_ref, pr_url, title;
    long added_by;
    string added_at;
    long updated_by;
    string updated_at;
}

private struct PlanPayload
{
    Disposition disposition;
    Nullable!long prior_plan_id;
    string coverage, completeness;
    ReviewRecord[] units;
    ArtifactRecord[] artifacts;
    RefRecord[] code_refs;
    ReviewStep[] considered_actions;
    string[] evidence_refs;
    string reason;
}

private struct StepPayload
{
    long plan_id;
    string plan_hash;
    long artifact_version_id;
    string artifact_hash;
    ReviewStep step_name;
    long attempt_no;
    Classification classification;
    string[] evidence_refs;
    string reason;
}

private struct Envelope(P)
{
    string company;
    long ticket, actor;
    string kind, request_key;
    long format_version;
    string mode, execution_authority;
    P payload;
}

// ── canonical form ──

private string jsonName(string field) => field.length && field[$ - 1] == '_' ? field[0 .. $ - 1] : field;

private template SortedFields(T)
{
    enum SortedFields = [FieldNameTuple!T].sort!((a, b) => jsonName(a) < jsonName(b)).array;
}

/**
 * A value as canonical JSON: an object's keys in order, nothing between the tokens. A part marked optional is
 * left out when it is not given; any other without a value is written null.
 */
string canonical(T)(const T value)
{
    alias U = Unqual!T;
    static if (is(U == enum)) return quoted(cast(OriginalType!U) value);
    else static if (is(U == string)) return quoted(value);
    else static if (is(U == bool)) return value ? "true" : "false";
    else static if (is(U : long)) return value.to!string;
    else static if (is(U : Nullable!V, V)) return value.isNull ? "null" : canonical(value.get);
    else static if (is(U : V[], V))
    {
        string[] parts;
        foreach (ref element; value) parts ~= canonical(element);
        return "[" ~ parts.join(",") ~ "]";
    }
    else static if (is(U == struct))
    {
        string[] parts;
        static foreach (name; SortedFields!U)
        {{
            static if (hasUDA!(__traits(getMember, U, name), OptionalAttribute))
            {
                if (!__traits(getMember, value, name).isNull) parts ~= quoted(jsonName(name)) ~ ":" ~ canonical(__traits(getMember, value, name));
            }
            else parts ~= quoted(jsonName(name)) ~ ":" ~ canonical(__traits(getMember, value, name));
        }}
        return "{" ~ parts.join(",") ~ "}";
    }
    else static assert(0, "No canonical form for " ~ T.stringof);
}

/// The hash of a value in one domain, so that the same bytes hash apart as different kinds of thing.
string hashOf(string domain, string canonicalJson)
{
    import std.ascii : LetterCase;
    import std.digest : toHexString;
    import std.digest.sha : SHA256;

    SHA256 sha;
    sha.start();
    sha.put(cast(const(ubyte)[]) ("headcount.finalisation.metadata." ~ domain ~ ".v1\0"));
    sha.put(cast(const(ubyte)[]) canonicalJson);
    return sha.finish().toHexString!(LetterCase.lower).idup;
}

// ── what a record may hold ──

private bool isDigest(string s) => s.length == 64 && s.all!(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));

private bool isRequestKey(string s)
{
    import std.ascii : isAlphaNum;

    return s.length >= 1 && s.length <= 128 && s.all!(c => isAlphaNum(c) || c == '.' || c == '_' || c == ':' || c == '-');
}

// Collects what is wrong, each fault under the path of what it is about, in the words callers have always been given.
private struct Faults
{
    string[] found;
    string prefix;

    private string at(string path) => prefix.length ? (path.length ? prefix ~ "." ~ path : prefix) : path;

    void key(string path, string value)
    {
        if (!isRequestKey(value)) found ~= at(path) ~ ": Invalid string: must match pattern /^[A-Za-z0-9._:-]{1,128}$/";
    }

    void digest(string path, string value)
    {
        if (!isDigest(value)) found ~= at(path) ~ ": Invalid string: must match pattern /^[a-f0-9]{64}$/";
    }

    void positive(string path, long value)
    {
        if (value <= 0) found ~= at(path) ~ ": Too small: expected number to be >0";
    }

    void text(string path, string value)
    {
        if (value.jsLength > 4000) found ~= at(path) ~ ": Too big: expected string to have <=4000 characters";
        else if (value.any!(c => c < 0x20 || c == 0x7f)) found ~= at(path) ~ ": Invalid input";
    }

    void atMost(string path, size_t length, size_t most)
    {
        if (length > most) found ~= at(path) ~ ": Too big: expected array to have <=" ~ most.to!string ~ " items";
    }

    void evidence(const string[] refs)
    {
        atMost("evidence_refs", refs.length, 100);
        foreach (i, r; refs)
            if (r.jsLength > 200) found ~= at("evidence_refs." ~ i.to!string) ~ ": Too big: expected string to have <=200 characters";
    }

    void identity(const Identity id)
    {
        bool given;
        static foreach (name; FieldNameTuple!Identity)
        {
            if (!__traits(getMember, id, name).isNull)
            {
                text("identity." ~ jsonName(name), __traits(getMember, id, name).get);
                if (__traits(getMember, id, name).get.length) given = true;
            }
        }
        if (!given) found ~= at("identity") ~ ": Provide a declared identity";
    }

    void token(string path, const Token t)
    {
        positive(path ~ ".id", t.id);
        digest(path ~ ".hash", t.hash);
    }

    void token(string path, const ArtifactToken t)
    {
        positive(path ~ ".id", t.id);
        digest(path ~ ".hash", t.hash);
        positive(path ~ ".version", t.version_);
    }
}

/// What is wrong with an artifact declaration as given, each fault under `prefix`; nothing when it is sound.
string[] faults(const ArtifactInput a, string prefix = null)
{
    auto f = Faults(null, prefix);
    f.key("request_key", a.request_key);
    if (!a.predecessor.isNull) f.token("predecessor", a.predecessor.get);
    f.identity(a.identity);
    f.evidence(a.evidence_refs);
    f.text("reason", a.reason);
    return f.found;
}

/// ditto, of a plan.
string[] faults(const PlanInput a, string prefix = null)
{
    auto f = Faults(null, prefix);
    f.key("request_key", a.request_key);
    if (!a.predecessor.isNull) f.token("predecessor", a.predecessor.get);
    f.atMost("units", a.units.length, 100);
    foreach (i, u; a.units)
    {
        const at = "units." ~ i.to!string;
        f.positive(at ~ ".request_event_id", u.request_event_id);
        f.digest(at ~ ".source_id", u.source_id);
        if (!u.result_event_id.isNull) f.positive(at ~ ".result_event_id", u.result_event_id.get);
    }
    f.atMost("artifacts", a.artifacts.length, 500);
    foreach (i, t; a.artifacts) f.token("artifacts." ~ i.to!string, t);
    f.atMost("code_refs", a.code_refs.length, 500);
    foreach (i, r; a.code_refs)
    {
        f.positive("code_refs." ~ i.to!string ~ ".id", r.id);
        f.positive("code_refs." ~ i.to!string ~ ".version", r.version_);
    }
    f.atMost("considered_actions", a.considered_actions.length, 5);
    f.evidence(a.evidence_refs);
    f.text("reason", a.reason);
    return f.found;
}

/// ditto, of an observation.
string[] faults(const StepInput a, string prefix = null)
{
    auto f = Faults(null, prefix);
    f.key("request_key", a.request_key);
    f.token("plan", a.plan);
    f.token("artifact", a.artifact);
    if (!a.previous.isNull)
    {
        f.positive("previous.attempt_no", a.previous.get.attempt_no);
        f.digest("previous.hash", a.previous.get.hash);
    }
    f.evidence(a.evidence_refs);
    f.text("reason", a.reason);
    return f.found;
}

private bool ascending(T)(const T[] values) => values.length < 2 || iota(1, values.length).all!(i => values[i - 1] < values[i]);

private auto iota(size_t from, size_t to)
{
    import std.range : stdIota = iota;

    return stdIota(from, to);
}

private void sound(bool condition, string otherwise)
{
    if (!condition) throw new Exception(otherwise);
}

// What every stored record says of itself, whatever it holds.
private void checkEnvelope(E)(const E e, Kind kind)
{
    sound(e.kind == cast(string) kind && e.format_version == 1 && e.mode == "metadata" && e.execution_authority == "none", "Invalid metadata envelope");
    sound(e.company.length >= 1 && e.company.jsLength <= 128 && e.ticket > 0 && e.actor > 0 && isRequestKey(e.request_key), "Invalid metadata envelope");
}

private void checkArtifactRecord(const ArtifactRecord a)
{
    sound(a.id > 0 && a.ticket_id > 0 && a.recorded_by > 0 && a.metadata_event_id > 0 && a.version_ > 0 && a.mode == "metadata" && a.execution_authority == "none"
        && isDigest(a.hash) && isDigest(a.request_hash) && isRequestKey(a.request_key) && a.canonical_json.length <= 1024 * 1024
        && (a.series_root_id.isNull || a.series_root_id.get > 0) && (a.predecessor_id.isNull || a.predecessor_id.get > 0), "Invalid artifact snapshot");
}

/**
 * The hash a record of one kind must carry, given its canonical JSON. Refused, by throwing, when the text is
 * not exactly the canonical form of a sound record of that kind. This is what the database calls.
 */
string metadataHash(string kind, string json)
{
    switch (kind)
    {
    case "artifact":
        sound(json.length <= 64 * 1024, "Metadata exceeds size limit");
        const e = deserializeJson!(Envelope!ArtifactPayload)(parseJsonString(json));
        sound(canonical(e) == json, "Noncanonical metadata");
        checkEnvelope(e, Kind.artifact);
        ArtifactInput as = {request_key: e.request_key, state: e.payload.state, kind: e.payload.kind, identity: e.payload.identity, evidence_refs: e.payload.evidence_refs.dup,
            reason: e.payload.reason};
        sound(!faults(as).length && e.payload.version_ > 0 && (e.payload.predecessor_id.isNull || e.payload.predecessor_id.get > 0)
            && (e.payload.series_root_id.isNull || e.payload.series_root_id.get > 0), "Invalid artifact metadata");
        sound(ascending(e.payload.evidence_refs), "Noncanonical evidence set");
        break;
    case "plan":
        sound(json.length <= 1024 * 1024, "Metadata exceeds size limit");
        const e = deserializeJson!(Envelope!PlanPayload)(parseJsonString(json));
        sound(canonical(e) == json, "Noncanonical metadata");
        checkEnvelope(e, Kind.plan);
        const p = e.payload;
        auto f = Faults();
        f.evidence(p.evidence_refs);
        f.text("reason", p.reason);
        sound(!f.found.length && p.coverage == "declared_required_set" && p.completeness == "unverified" && (p.prior_plan_id.isNull || p.prior_plan_id.get > 0)
            && p.units.length <= 100 && p.artifacts.length <= 500 && p.code_refs.length <= 500 && p.considered_actions.length <= 5, "Invalid plan metadata");
        sound(ascending(p.evidence_refs), "Noncanonical evidence set");
        sound(ascending(p.units.map!(u => u.request_event_id).array) && ascending(p.artifacts.map!(a => a.id).array) && ascending(p.code_refs.map!(r => r.id).array)
            && ascending(p.considered_actions.map!(a => cast(string) a).array), "Noncanonical snapshot sets");
        foreach (u; p.units) sound(u.ticket_id == e.ticket && isDigest(u.source_id) && u.request_event_id > 0, "Cross-boundary snapshot");
        foreach (r; p.code_refs) sound(r.ticket_id == e.ticket && r.id > 0 && r.version_ > 0, "Cross-boundary snapshot");
        foreach (a; p.artifacts)
        {
            checkArtifactRecord(a);
            sound(a.ticket_id == e.ticket && a.company_id == e.company && metadataHash("artifact", a.canonical_json) == a.hash, "Cross-boundary snapshot");
        }
        break;
    case "step":
        sound(json.length <= 16 * 1024, "Metadata exceeds size limit");
        const e = deserializeJson!(Envelope!StepPayload)(parseJsonString(json));
        sound(canonical(e) == json, "Noncanonical metadata");
        checkEnvelope(e, Kind.step);
        const p = e.payload;
        auto f = Faults();
        f.evidence(p.evidence_refs);
        f.text("reason", p.reason);
        sound(!f.found.length && p.plan_id > 0 && p.artifact_version_id > 0 && p.attempt_no > 0 && isDigest(p.plan_hash) && isDigest(p.artifact_hash), "Invalid observation metadata");
        sound(ascending(p.evidence_refs), "Noncanonical evidence set");
        break;
    default:
        throw new Exception("Unknown metadata kind");
    }
    return hashOf(kind, json);
}

static this()
{
    DB.metadataHash = &metadataHash;
}

private string tableOf(Kind kind) => kind == Kind.artifact ? "finalisation_artifacts" : kind == Kind.plan ? "finalisation_plans" : "finalisation_steps";

// SQL saying that everything a plan's JSON holds is still as the plan holds it: its artifacts current, its review rounds and code references unchanged.
private string snapshotFresh(string json, string ticket, string company)
{
    static string matches(string[] columns, string row) => columns.map!(k => "json_extract(e.value,'$." ~ k ~ "') IS " ~ row ~ "." ~ k).join(" AND ");
    enum artifactColumns = ["id", "company_id", "ticket_id", "mode", "execution_authority", "canonical_json", "hash", "request_key", "request_hash", "recorded_by", "recorded_at",
            "metadata_event_id", "series_root_id", "predecessor_id", "version", "state", "kind"];
    enum reviewColumns = ["request_event_id", "ticket_id", "round", "requester_id", "reviewer_id", "item_id", "source_id", "packet_json", "result_json", "result_event_id", "created_at",
            "submitted_at", "superseded_at"];
    enum refColumns = ["id", "ticket_id", "version", "repo_url", "local_path", "branch", "base_ref", "pr_url", "title", "added_by", "added_at", "updated_by", "updated_at"];
    return "NOT EXISTS (SELECT 1 FROM json_each(" ~ json ~ ",'$.payload.artifacts') e WHERE NOT EXISTS (
        SELECT 1 FROM finalisation_artifacts a WHERE " ~ matches(artifactColumns, "a") ~ " AND a.company_id=" ~ company ~ " AND a.ticket_id=" ~ ticket ~ "
          AND a.state<>'withdrawn' AND NOT EXISTS(SELECT 1 FROM finalisation_artifacts c WHERE c.predecessor_id=a.id)))
      AND NOT EXISTS (SELECT 1 FROM json_each(" ~ json ~ ",'$.payload.units') e WHERE NOT EXISTS (
        SELECT 1 FROM review_rounds r WHERE " ~ matches(reviewColumns, "r") ~ " AND r.ticket_id=" ~ ticket ~ "))
      AND (SELECT COUNT(*) FROM ticket_code_refs WHERE ticket_id=" ~ ticket ~ ")=json_array_length(" ~ json ~ ",'$.payload.code_refs')
      AND NOT EXISTS (SELECT 1 FROM json_each(" ~ json ~ ",'$.payload.code_refs') e WHERE NOT EXISTS (
        SELECT 1 FROM ticket_code_refs r WHERE " ~ matches(refColumns, "r") ~ " AND r.ticket_id=" ~ ticket ~ "))";
}

final class Finalisation
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    private string home() => company.context.id;

    // Who may record: the ticket's assignee or owner, or a manager; an operator's attestation is a manager's alone.
    private void authorize(StaffId by, TicketId ticket, bool operator = false)
    {
        const who = company.org.staff(by);
        const t = company.tickets.get(ticket);
        const manages = company.org.canManage(who);
        const theirs = t.assignee_id == Nullable!StaffId(by) || t.owner_id == Nullable!StaffId(by);
        if (who.status != StaffStatus.active || (operator ? !manages : !theirs && !manages)) fail("Not authorized to record this finalisation metadata.");
    }

    // The evidence named, each as it is properly written, once, in order. Evidence of another ticket is refused.
    private string[] evidence(TicketId ticket, const string[] given)
    {
        string[] named;
        foreach (reference; given)
        {
            const r = company.links.resolve(reference);
            if (r.kind == Entity.ticket && r.row != ticket.value) fail("Cross-ticket evidence reference.");
            if (r.kind == Entity.vault || r.kind == Entity.session)
            {
                const what = cast(string) r.kind;
                auto target = db.get("SELECT ticket_id FROM " ~ (r.kind == Entity.vault ? "vault" : "sessions") ~ " WHERE id=?", r.row);
                if (!target.found) fail("Missing " ~ what ~ " evidence in the owning company.");
                if (target["ticket_id"].type == Json.Type.int_ && target["ticket_id"].get!long != ticket.value) fail("Cross-ticket " ~ what ~ " evidence.");
            }
            named ~= company.links.label(r);
        }
        return named.sort.uniq.array;
    }

    private Json row(Kind kind, TicketId ticket, long id)
    {
        auto r = db.get("SELECT * FROM " ~ tableOf(kind) ~ " WHERE company_id=? AND ticket_id=? AND id=?", home, ticket, id);
        if (!r.found) fail("Metadata reference is missing or belongs to another company/ticket.");
        return r;
    }

    // An earlier record made with the same request key: the same request again gets the same record, any other is refused.
    private Json retried(Kind kind, TicketId ticket, StaffId by, string key, string requestHash)
    {
        auto old = db.get("SELECT * FROM " ~ tableOf(kind) ~ " WHERE company_id=? AND request_key=?", home, key);
        if (old.found && (old["ticket_id"].get!long != ticket.value || old["recorded_by"].get!long != by.value || old["request_hash"].get!string != requestHash))
            fail("Conflicting metadata request key.");
        return old;
    }

    private string requestHash(I)(string domain, StaffId by, TicketId ticket, const I input)
    {
        return hashOf(domain, `{"actor":` ~ by.value.to!string ~ `,"company":` ~ quoted(home) ~ `,"input":` ~ canonical(input) ~ `,"ticket":` ~ ticket.value.to!string ~ "}");
    }

    // What every record's row starts with, in the order of COMMON.
    private static struct Common
    {
        string company;
        TicketId ticket;
        string json, hash, key, requestHash;
        StaffId by;
        string at;
        EventId event;
    }

    private enum COMMON = "company_id,ticket_id,canonical_json,hash,request_key,request_hash,recorded_by,recorded_at,metadata_event_id";

    // Store a record: its event first, which the row must name, then the row, written by the caller with the columns of its kind.
    private Json save(P)(Kind kind, StaffId by, TicketId ticket, string key, const P payload, string requestHash, long delegate(Common) insert)
    {
        const json = canonical(Envelope!P(home, ticket.value, by.value, cast(string) kind, key, 1, "metadata", "none", cast(P) payload));
        const hash = metadataHash(cast(string) kind, json);
        const event = company.events.emit(Emit(type: "finalisation.metadata." ~ cast(string) kind, entity: company.refer(ticket), actor: by,
            summary: "T-" ~ ticket.to!string ~ ": " ~ cast(string) kind ~ " metadata recorded (no execution authority)",
            payload: Json(["company": Json(home), "hash": Json(hash), "request_key": Json(key), "mode": Json("metadata"), "execution_authority": Json("none")])));
        const at = db.get("SELECT created_at FROM events WHERE id=?", event)["created_at"].get!string;
        return row(kind, ticket, insert(Common(home, ticket, json, hash, key, requestHash, by, at, event)));
    }

    private bool planFresh(Json plan)
    {
        return db.get("SELECT 1 FROM finalisation_plans p WHERE p.id=? AND p.company_id=? AND p.ticket_id=? AND (" ~ snapshotFresh("p.canonical_json", "p.ticket_id", "p.company_id") ~ ")",
            plan["id"].get!long, home, plan["ticket_id"].get!long).found;
    }

    // A record as it is shown: what it holds, and where it stands now. None of it says anything was carried out.
    private Json view(Kind kind, Json r)
    {
        r["mode"] = "metadata";
        r["execution_authority"] = "none";
        r["finalised"] = false;
        if (kind == Kind.step)
        {
            auto p = row(Kind.plan, TicketId(r["ticket_id"].get!long), r["plan_id"].get!long);
            r["current"] = false;
            r["status"] = "historical_metadata";
            r["plan_current"] = p["disposition"].get!string == "proposal" && planFresh(p) && !db.get("SELECT 1 FROM finalisation_plans WHERE prior_plan_id=?", p["id"].get!long).found;
            r["meaning"] = "An immutable simulated/blocked/informational observation, never an execution outcome.";
            return r;
        }
        const superseded = db.get("SELECT 1 FROM " ~ tableOf(kind) ~ " WHERE " ~ (kind == Kind.artifact ? "predecessor_id" : "prior_plan_id") ~ "=?", r["id"].get!long).found;
        const fresh = kind != Kind.plan || planFresh(r);
        const withdrawn = kind == Kind.artifact ? r["state"].get!string == "withdrawn" : r["disposition"].get!string == "withdrawal";
        r["current"] = !superseded && fresh && !withdrawn;
        r["status"] = superseded ? "superseded" : !fresh ? "stale" : withdrawn ? "withdrawn" : "needs_evidence";
        r["meaning"] = "Retained metadata only; physical ownership, complete coverage and execution permission are unverified.";
        return r;
    }

    /// Declare something made for a ticket, or a newer version of such a declaration, or withdraw one.
    Json recordArtifact(StaffId by, TicketId ticket, ArtifactInput a)
    {
        import std.string : strip;

        return db.tx({
            authorize(by, ticket, a.state == ArtifactState.operator_attested_metadata);
            if (!a.reason.strip.length) fail("Give a metadata assertion reason.");
            a.evidence_refs = evidence(ticket, a.evidence_refs);
            const asked = requestHash("artifact-request", by, ticket, a);
            auto old = retried(Kind.artifact, ticket, by, a.request_key, asked);
            if (old.found) return view(Kind.artifact, old);
            ArtifactPayload payload = {state: a.state, kind: a.kind, identity: a.identity, evidence_refs: a.evidence_refs, reason: a.reason, version_: 1};
            if (!a.predecessor.isNull)
            {
                const token = a.predecessor.get;
                auto previous = row(Kind.artifact, ticket, token.id);
                if (previous["hash"].get!string != token.hash || previous["version"].get!long != token.version_ || previous["state"].get!string == "withdrawn"
                    || previous["kind"].get!string != cast(string) a.kind || db.get("SELECT 1 FROM finalisation_artifacts WHERE predecessor_id=?", token.id).found)
                    fail("Artifact CAS conflict.");
                payload.predecessor_id = token.id;
                payload.series_root_id = previous["series_root_id"].type == Json.Type.int_ ? previous["series_root_id"].get!long : token.id;
                payload.version_ = token.version_ + 1;
            }
            else if (a.state == ArtifactState.withdrawn) fail("Cannot withdraw an unknown artifact.");
            return view(Kind.artifact, save(Kind.artifact, by, ticket, a.request_key, payload, asked, (Common c) => db.insert(
                "INSERT INTO finalisation_artifacts (" ~ COMMON ~ ",predecessor_id,series_root_id,version,state,kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", c.tupleof,
                payload.predecessor_id, payload.series_root_id, payload.version_, cast(string) a.state, cast(string) a.kind)));
        });
    }

    // One of each, by its key, in order. Two of one key that differ cannot both be meant.
    private static T[] distinct(T)(T[] values, long delegate(const T) key)
    {
        T[] kept;
        foreach (v; values)
        {
            bool known;
            foreach (k; kept)
                if (key(k) == key(v))
                {
                    if (canonical(k) != canonical(v)) fail("Contradictory duplicate metadata IDs.");
                    known = true;
                }
            if (!known) kept ~= v;
        }
        kept.sort!((a, b) => key(a) < key(b));
        return kept;
    }

    /**
     * Propose what to do about a ticket's work, or withdraw the proposal. It names exactly the review rounds,
     * artifacts and code references it was drawn up against, and is refused if any of them has moved, or if
     * it does not follow the ticket's latest plan.
     */
    Json recordPlan(StaffId by, TicketId ticket, PlanInput a)
    {
        import std.string : strip;

        return db.tx({
            authorize(by, ticket);
            if (!a.reason.strip.length) fail("Give a proposal reason.");
            a.units = distinct!UnitToken(a.units, u => u.request_event_id);
            a.artifacts = distinct!ArtifactToken(a.artifacts, t => t.id);
            a.code_refs = distinct!CodeRefToken(a.code_refs, r => r.id);
            a.considered_actions = a.considered_actions.sort!((x, y) => cast(string) x < cast(string) y).uniq.array;
            a.evidence_refs = evidence(ticket, a.evidence_refs);
            const asked = requestHash("plan-request", by, ticket, a);
            auto old = retried(Kind.plan, ticket, by, a.request_key, asked);
            if (old.found) return view(Kind.plan, old);
            auto leaf = db.get("SELECT p.* FROM finalisation_plans p WHERE company_id=? AND ticket_id=? AND NOT EXISTS(SELECT 1 FROM finalisation_plans c WHERE c.prior_plan_id=p.id)", home, ticket);
            if (a.predecessor.isNull ? leaf.found : !leaf.found || leaf["id"].get!long != a.predecessor.get.id || leaf["hash"].get!string != a.predecessor.get.hash) fail("Plan CAS conflict.");
            PlanPayload payload = {disposition: a.disposition, coverage: "declared_required_set", completeness: "unverified", considered_actions: a.considered_actions,
                evidence_refs: a.evidence_refs, reason: a.reason};
            if (leaf.found) payload.prior_plan_id = leaf["id"].get!long;
            foreach (token; a.units)
            {
                // The columns are named: what a plan holds of a review round is fixed, whatever the table gains later.
                auto r = db.one!ReviewRecord("SELECT request_event_id,ticket_id,round,requester_id,reviewer_id,item_id,source_id,packet_json,result_json,result_event_id,created_at,
                    submitted_at,superseded_at FROM review_rounds WHERE request_event_id=? AND ticket_id=?", token.request_event_id, ticket);
                if (r.isNull || token.source_id != r.get.source_id || token.result_event_id != r.get.result_event_id || token.superseded_at != r.get.superseded_at)
                    fail("Review source CAS conflict.");
                payload.units ~= r.get;
            }
            foreach (token; a.artifacts)
            {
                row(Kind.artifact, ticket, token.id);
                const r = db.one!ArtifactRecord("SELECT * FROM finalisation_artifacts WHERE id=?", token.id).get;
                if (r.hash != token.hash || r.version_ != token.version_ || r.state == ArtifactState.withdrawn
                    || db.get("SELECT 1 FROM finalisation_artifacts WHERE predecessor_id=?", r.id).found) fail("Artifact snapshot CAS conflict.");
                payload.artifacts ~= r;
            }
            payload.code_refs = db.list!RefRecord("SELECT * FROM ticket_code_refs WHERE ticket_id=? ORDER BY id", ticket);
            if (payload.code_refs.map!(r => CodeRefToken(r.id, r.version_)).array != a.code_refs) fail("Full code-reference set CAS conflict.");
            return view(Kind.plan, save(Kind.plan, by, ticket, a.request_key, payload, asked, (Common c) => db.insert(
                "INSERT INTO finalisation_plans (" ~ COMMON ~ ",prior_plan_id,disposition) VALUES (?,?,?,?,?,?,?,?,?,?,?)", c.tupleof, payload.prior_plan_id, cast(string) a.disposition)));
        });
    }

    /**
     * Note what was seen of one step of a plan for one artifact: a simulation, a blockage, or a remark. It
     * names the plan and artifact exactly and the attempt before it, and is refused when the plan is no longer
     * the current proposal. It never says the step was done.
     */
    Json recordObservation(StaffId by, TicketId ticket, StepInput a)
    {
        import std.string : strip;

        return db.tx({
            authorize(by, ticket);
            if (!a.reason.strip.length) fail("Give an observation reason.");
            a.evidence_refs = evidence(ticket, a.evidence_refs);
            const asked = requestHash("step-request", by, ticket, a);
            auto old = retried(Kind.step, ticket, by, a.request_key, asked);
            if (old.found) return view(Kind.step, old);
            auto plan = row(Kind.plan, ticket, a.plan.id), artifact = row(Kind.artifact, ticket, a.artifact.id);
            if (plan["hash"].get!string != a.plan.hash || artifact["hash"].get!string != a.artifact.hash || artifact["version"].get!long != a.artifact.version_)
                fail("Observation identity conflict.");
            if (!planFresh(plan) || plan["disposition"].get!string != "proposal" || db.get("SELECT 1 FROM finalisation_plans WHERE prior_plan_id=?", a.plan.id).found)
                fail("Proposal is stale or superseded.");
            auto last = db.get("SELECT * FROM finalisation_steps WHERE company_id=? AND ticket_id=? AND plan_id=? AND artifact_version_id=? AND step_name=? ORDER BY attempt_no DESC LIMIT 1",
                home, ticket, a.plan.id, a.artifact.id, cast(string) a.step_name);
            if (a.previous.isNull ? last.found : !last.found || last["hash"].get!string != a.previous.get.hash || last["attempt_no"].get!long != a.previous.get.attempt_no)
                fail("Observation attempt CAS conflict.");
            StepPayload payload = {plan_id: a.plan.id, plan_hash: a.plan.hash, artifact_version_id: a.artifact.id, artifact_hash: a.artifact.hash, step_name: a.step_name,
                attempt_no: last.found ? last["attempt_no"].get!long + 1 : 1, classification: a.classification, evidence_refs: a.evidence_refs, reason: a.reason};
            return view(Kind.step, save(Kind.step, by, ticket, a.request_key, payload, asked, (Common c) => db.insert(
                "INSERT INTO finalisation_steps (" ~ COMMON ~ ",plan_id,artifact_version_id,step_name,attempt_no,classification) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", c.tupleof,
                a.plan.id, a.artifact.id, cast(string) a.step_name, payload.attempt_no, cast(string) a.classification)));
        });
    }

    /// The records of a ticket, newest first, a hundred of each kind at most; or one record, by kind and id.
    Json read(TicketId ticket, Nullable!Kind kind = Nullable!Kind.init, Nullable!long id = Nullable!long.init)
    {
        company.tickets.get(ticket);
        if (!id.isNull)
        {
            if (kind.isNull) fail("Choose a metadata kind for a record ID.");
            return view(kind.get, row(kind.get, ticket, id.get));
        }
        auto result = Json(["mode": Json("metadata"), "execution_authority": Json("none"), "finalised": Json(false), "limit_per_kind": Json(100)]);
        foreach (k; kind.isNull ? [Kind.artifact, Kind.plan, Kind.step] : [kind.get])
        {
            auto list = Json.emptyArray;
            foreach (r; db.all("SELECT * FROM " ~ tableOf(k) ~ " WHERE company_id=? AND ticket_id=? ORDER BY id DESC LIMIT 100", home, ticket)) list ~= view(k, r);
            result[cast(string) k] = list;
        }
        return result;
    }
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, rmdirRecurse, tempDir;
    import std.path : buildPath;

    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;

    // The canonical form and both hashes are those the records already stored were made with.
    Identity where;
    where.path = "/work/répo \"q\"";
    const env = Envelope!ArtifactPayload("main", 1, 2, "artifact", "k1", 1, "metadata", "none",
        ArtifactPayload(ArtifactState.declared, ArtifactKind.repository, where, ["T-1"], "because", Nullable!long.init, Nullable!long.init, 1));
    const json = canonical(env);
    assert(json == `{"actor":2,"company":"main","execution_authority":"none","format_version":1,"kind":"artifact","mode":"metadata","payload":{"evidence_refs":["T-1"],`
        ~ `"identity":{"path":"/work/répo \"q\""},"kind":"repository","predecessor_id":null,"reason":"because","series_root_id":null,"state":"declared","version":1},"request_key":"k1","ticket":1}`);
    assert(metadataHash("artifact", json) == "0ee7ef6c8a0d3e785e60676ae10d3f64ba9f04d02bb64615887a4aa33359156a");
    Identity plain;
    plain.path = "/work/repo";
    ArtifactInput good = {request_key: "k1", state: ArtifactState.declared, kind: ArtifactKind.repository, identity: plain, evidence_refs: ["T-1"], reason: "because"};
    assert(hashOf("artifact-request", `{"actor":2,"company":"main","input":` ~ canonical(good) ~ `,"ticket":1}`) == "a5b6afee38fe6c29b2b26345028e4328eaba9fd48c735bcb4710ad7925f4a877");
    // Anything but the canonical bytes of a sound record is refused.
    assert(collectExceptionMsg(metadataHash("artifact", json[0 .. $ - 1] ~ " }")) == "Noncanonical metadata" && collectExceptionMsg(metadataHash("step", json)).length
        && collectExceptionMsg(metadataHash("artifact", json.replaceFirstText(`"ticket":1`, `"ticket":0`))) == "Invalid metadata envelope"
        && collectExceptionMsg(metadataHash("other", json)) == "Unknown metadata kind");

    // What is wrong with an input is said in full, under the path of each part.
    ArtifactInput bad = {request_key: "bad key", predecessor: ArtifactToken(0, "zz", 1), state: ArtifactState.declared, kind: ArtifactKind.helper, evidence_refs: ["x"], reason: "a\x01b"};
    assert(faults(bad, "input") == ["input.request_key: Invalid string: must match pattern /^[A-Za-z0-9._:-]{1,128}$/", "input.predecessor.id: Too small: expected number to be >0",
        "input.predecessor.hash: Invalid string: must match pattern /^[a-f0-9]{64}$/", "input.identity: Provide a declared identity", "input.reason: Invalid input"]);
    assert(!faults(good).length);

    auto company = testCompany();
    scope (exit) company.close();
    const root = buildPath(tempDir, "headcount-finalisation-test");
    if (root.exists) rmdirRecurse(root);
    scope (exit) if (root.exists) rmdirRecurse(root);
    company.db.context = new CompanyContext(root, "main");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const bea = company.org.hire(Hire(handle: "bea", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Write the store", assignee: "ada"));
    const other = company.tickets.create(CreateTicket(by: manu, title: "Another"));
    auto records = company.finalisation;
    const name = "T-" ~ ticket.to!string;

    // An artifact is declared by the ticket's people; an operator's attestation is a manager's; evidence must be the ticket's own.
    good.evidence_refs = [name, " " ~ name];
    assert(collectExceptionMsg(records.recordArtifact(bea, ticket, good)) == "Not authorized to record this finalisation metadata.");
    auto attested = good;
    attested.state = ArtifactState.operator_attested_metadata;
    assert(collectExceptionMsg(records.recordArtifact(ada, ticket, attested)) == "Not authorized to record this finalisation metadata.");
    auto foreign = good;
    foreign.evidence_refs = ["T-" ~ other.to!string];
    assert(collectExceptionMsg(records.recordArtifact(ada, ticket, foreign)) == "Cross-ticket evidence reference.");
    foreign.evidence_refs = ["V-99"];
    assert(collectExceptionMsg(records.recordArtifact(ada, ticket, foreign)) == "Missing vault evidence in the owning company.");
    auto first = records.recordArtifact(ada, ticket, good);
    assert(first["id"] == 1 && first["version"] == 1 && first["status"] == "needs_evidence" && first["current"] == true && first["finalised"] == false
        && first["hash"].get!string == metadataHash("artifact", first["canonical_json"].get!string) && first["canonical_json"].get!string.canFind(`"evidence_refs":["` ~ name ~ `"]`), first.toString);
    // The same request again is the same record; the same key for another request is refused.
    assert(records.recordArtifact(ada, ticket, good)["id"] == 1);
    auto changed = good;
    changed.reason = "something else";
    assert(collectExceptionMsg(records.recordArtifact(ada, ticket, changed)) == "Conflicting metadata request key.");

    // A newer version names the one it follows exactly, and only the latest can be followed.
    ArtifactInput second = good;
    second.request_key = "k2";
    second.predecessor = ArtifactToken(1, first["hash"].get!string, 1);
    auto followed = records.recordArtifact(ada, ticket, second);
    assert(followed["version"] == 2 && followed["predecessor_id"] == 1 && followed["series_root_id"] == 1 && records.read(ticket, Nullable!Kind(Kind.artifact), Nullable!long(1))["status"] == "superseded");
    second.request_key = "k3";
    assert(collectExceptionMsg(records.recordArtifact(ada, ticket, second)) == "Artifact CAS conflict.");
    ArtifactInput gone = good;
    gone.request_key = "k4";
    gone.state = ArtifactState.withdrawn;
    assert(collectExceptionMsg(records.recordArtifact(ada, ticket, gone)) == "Cannot withdraw an unknown artifact.");

    // A plan names what it was drawn up against; an observation names the plan, the artifact and the attempt before it.
    PlanInput plan = {request_key: "p1", disposition: Disposition.proposal, artifacts: [ArtifactToken(2, followed["hash"].get!string, 2)],
        considered_actions: [ReviewStep.retention_review, ReviewStep.hold_review, ReviewStep.retention_review], evidence_refs: [name], reason: "Keep the repository"};
    auto stale = plan;
    stale.artifacts = [ArtifactToken(1, first["hash"].get!string, 1)];
    assert(collectExceptionMsg(records.recordPlan(ada, ticket, stale)) == "Artifact snapshot CAS conflict.");
    auto proposed = records.recordPlan(ada, ticket, plan);
    assert(proposed["id"] == 1 && proposed["status"] == "needs_evidence" && proposed["current"] == true
        && proposed["canonical_json"].get!string.canFind(`"considered_actions":["hold_review","retention_review"]`), proposed.toString);
    plan.request_key = "p2";
    assert(collectExceptionMsg(records.recordPlan(ada, ticket, plan)) == "Plan CAS conflict.");

    StepInput step = {request_key: "s1", plan: Token(1, proposed["hash"].get!string), artifact: ArtifactToken(2, followed["hash"].get!string, 2), step_name: ReviewStep.hold_review,
        classification: Classification.simulated, evidence_refs: [], reason: "Looked; nothing holds it"};
    auto seen = records.recordObservation(ada, ticket, step);
    assert(seen["attempt_no"] == 1 && seen["status"] == "historical_metadata" && seen["plan_current"] == true && seen["current"] == false);
    step.request_key = "s2";
    assert(collectExceptionMsg(records.recordObservation(ada, ticket, step)) == "Observation attempt CAS conflict.");
    step.previous = StepInput.Previous(1, seen["hash"].get!string);
    assert(records.recordObservation(ada, ticket, step)["attempt_no"] == 2);

    // A plan goes stale when what it was drawn up against moves, and nothing more may be observed under it.
    ArtifactInput third = good;
    third.request_key = "k5";
    third.predecessor = ArtifactToken(2, followed["hash"].get!string, 2);
    records.recordArtifact(ada, ticket, third);
    assert(records.read(ticket, Nullable!Kind(Kind.plan), Nullable!long(1))["status"] == "stale");
    step.request_key = "s3";
    step.previous = StepInput.Previous(2, records.read(ticket, Nullable!Kind(Kind.step), Nullable!long(2))["hash"].get!string);
    assert(collectExceptionMsg(records.recordObservation(ada, ticket, step)) == "Proposal is stale or superseded.");

    // Everything is read back, newest first, and nothing stored can be changed or removed.
    auto all = records.read(ticket);
    assert(all["artifact"].length == 3 && all["plan"].length == 1 && all["step"].length == 2 && all["artifact"][0]["id"] == 3 && all["limit_per_kind"] == 100 && all["finalised"] == false);
    assert(collectExceptionMsg(records.read(ticket, Nullable!Kind.init, Nullable!long(1))) == "Choose a metadata kind for a record ID.");
    assert(collectExceptionMsg(records.read(other, Nullable!Kind(Kind.artifact), Nullable!long(1))) == "Metadata reference is missing or belongs to another company/ticket.");
    assert(collectExceptionMsg(company.db.run("UPDATE finalisation_artifacts SET state='withdrawn' WHERE id=1")).canFind("Immutable finalisation metadata"));
    assert(collectExceptionMsg(company.db.run("DELETE FROM finalisation_steps")).canFind("Immutable finalisation metadata"));
}

version (unittest) private string replaceFirstText(string text, string from, string to)
{
    import std.array : replaceFirst;

    return text.replaceFirst(from, to);
}

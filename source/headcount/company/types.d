/// Row types, limits and small text helpers shared by the domain core.
module headcount.company.types;

import std.array : join, replace, split;
import std.conv : to;
import std.regex : ctRegex, matchFirst, replaceAll;
import std.string : strip, toLower;
import std.typecons : Nullable;

import vibe.data.json : Json;

public import headcount.id : Id, isId;

/// What a pause wants of the turn in progress.
enum PauseAsk : long
{
    none,
    stop, /// the agent is asked to pause, and the turn is stopped if it does not end soon
    ask, /// the agent is asked to pause, and the turn is left to end
}

/// A rule of the domain was broken; the message is written for the person or agent who asked.
class HeadcountError : Exception
{
    this(string msg, string file = __FILE__, size_t line = __LINE__)
    {
        super(msg, file, line);
    }
}

/// Nothing was saved, because what was to be replaced is no longer what the caller had read.
class ChangedMeanwhile : HeadcountError
{
    this(string msg)
    {
        super(msg);
    }
}

/// Why a server could not start, for a program that starts one and acts on the exit code.
class CannotServe : HeadcountError
{
    enum Because
    {
        portTaken = 43,
        companyRunning = 44, /// another host is running the company
    }

    immutable Because why;

    this(Because why, string msg)
    {
        super(msg);
        this.why = why;
    }
}

noreturn fail(string msg, string file = __FILE__, size_t line = __LINE__)
{
    throw new HeadcountError(msg, file, line);
}

/**
 * What a call gives that may first have to wait for the host: its outcome, or the means to look for it.
 * Work the host must do is queued, and the call is finished by whoever asks `poll` once that is done. A
 * caller that cannot wait takes the value as it is, which drops and refuses a call that would have to.
 */
struct Awaited(T)
{
    import core.time : Duration;

    private Nullable!T value;
    Nullable!T delegate() poll; /// finishes the call once the host has done its part; null while it has not, and a refusal is thrown
    void delegate() retire; /// drops what was queued, whatever came of it
    Duration within; /// how long the host's part may take

    this(T value)
    {
        this.value = value;
    }

    this(Nullable!T delegate() poll, void delegate() retire, Duration within)
    {
        this.poll = poll;
        this.retire = retire;
        this.within = within;
    }

    bool waits() const => poll !is null;

    /// The outcome of a call that had nothing to wait for.
    T now()
    {
        if (!waits) return value.get;
        retire();
        fail(UNSERVED);
    }
}

/// Said to a caller that cannot wait for the host.
enum UNSERVED = "Linked PRs require a running Serve. Use MCP or the web tool.";

/// The kinds of thing that can be referred to, tagged, linked, or be the subject of an event.
enum Entity : string
{
    ticket = "ticket",
    conversation = "conversation",
    project = "project",
    request = "request",
    article = "kb_article",
    staff = "staff",
    position = "position",
    account = "account",
    session = "session",
    vault = "vault",
    item = "item",
    landing = "landing",
    host = "host",
    forgeRepo = "forge_repo",
    // Kinds that links and events never name by text, listed so that they have typed IDs.
    message = "message",
    event = "event",
    notice = "notice",
    milestone = "milestone",
    attachment = "attachment",
    subscription = "subscription",
    template_ = "template",
    usageReset = "usage_reset",
    codeRef = "code_ref",
}

alias TicketId = Id!(Entity.ticket);
alias ConversationId = Id!(Entity.conversation);
alias ProjectId = Id!(Entity.project);
alias RequestId = Id!(Entity.request);
alias ArticleId = Id!(Entity.article);
alias StaffId = Id!(Entity.staff);
alias PositionId = Id!(Entity.position);
alias AccountId = Id!(Entity.account);
alias SessionId = Id!(Entity.session);
alias VaultId = Id!(Entity.vault);
alias ItemId = Id!(Entity.item);
alias MessageId = Id!(Entity.message);
alias EventId = Id!(Entity.event);
alias NoticeId = Id!(Entity.notice);
alias MilestoneId = Id!(Entity.milestone);
alias AttachmentId = Id!(Entity.attachment);
alias SubscriptionId = Id!(Entity.subscription);
alias TemplateId = Id!(Entity.template_);
alias UsageResetId = Id!(Entity.usageReset);
alias CodeRefId = Id!(Entity.codeRef);

/**
 * Any entity of any loaded company in one 64-bit value: the company's slot in the server's table of loaded
 * companies, the kind of thing, and its row. It compares, hashes and passes as an integer.
 *
 * The slot is assigned when a company is loaded and means nothing outside this process, so a `Ref` is never
 * stored and never sent: a database holds a kind's text and a row, and people see `T-12` or `@handle`.
 */
struct Ref
{
    enum ROW_BITS = 40, KIND_BITS = 8, COMPANY_BITS = 16;

    ulong bits;

    this(ushort company, Entity kind, long row)
    {
        import std.traits : EnumMembers;

        assert(row >= 0 && row < (1L << ROW_BITS), "row out of range for a Ref");
        ulong index;
        static foreach (i, member; EnumMembers!Entity)
            if (kind == member) index = i + 1;
        bits = (cast(ulong) company << (ROW_BITS + KIND_BITS)) | (index << ROW_BITS) | cast(ulong) row;
    }

    this(alias kind)(ushort company, Id!kind id)
    {
        this(company, kind, id.value);
    }

    /// The slot of the company it belongs to.
    ushort company() const => cast(ushort)(bits >> (ROW_BITS + KIND_BITS));

    Entity kind() const
    {
        import std.traits : EnumMembers;

        const index = (bits >> ROW_BITS) & ((1 << KIND_BITS) - 1);
        assert(index >= 1 && index <= EnumMembers!Entity.length, "a Ref that names nothing has no kind");
        return [EnumMembers!Entity][index - 1];
    }

    long row() const => cast(long)(bits & ((1UL << ROW_BITS) - 1));

    /// Whether it names anything.
    bool opCast(T : bool)() const => bits != 0;

    /// The typed ID, for a reference known to be of that kind.
    Id!wanted as(alias wanted)() const
    {
        assert(kind == wanted, "a Ref of another kind");
        return Id!wanted(row);
    }

    bool isA(Entity wanted) const => bits != 0 && kind == wanted;
}

unittest
{
    auto r = Ref(3, TicketId(12));
    assert(r && r.company == 3 && r.kind == Entity.ticket && r.row == 12 && r.as!(Entity.ticket) == TicketId(12) && r.isA(Entity.ticket) && !r.isA(Entity.staff));
    assert(r == Ref(3, Entity.ticket, 12) && r != Ref(4, Entity.ticket, 12) && r != Ref(3, Entity.staff, 12) && !Ref.init);
    assert(Ref(65_535, Entity.template_, (1L << 40) - 1).row == (1L << 40) - 1 && Ref(65_535, Entity.template_, 5).kind == Entity.template_);
    static assert(Ref.sizeof == 8);
    bool[Ref] seen = [r: true];
    assert(Ref(3, Entity.ticket, 12) in seen);
}

/// How far a Codex session's shell may reach.
enum CodexSandbox : string
{
    confined = "confined",
    full = "full", /// the host's own privileges
}

/// What happens to a session whose account runs out of quota.
enum ExhaustionMigration : string
{
    off = "off", /// it waits
    swap = "swap", /// it moves to another account the role offers
    handover = "handover", /// its work is handed to a fresh session on another account
}

/// A change to a setting that can also be returned to its default. Not given, the setting stays as it is.
struct Change(T)
{
    bool given;
    Nullable!T value; /// null returns the setting to its default

    static Change set(T value) => Change(true, Nullable!T(value));
    static Change reset() => Change(true, Nullable!T.init);
}

enum PositionKind : string
{
    standing = "standing", /// a persistent role
    worker = "worker", /// a pool that temporary staff are spawned into
}

enum StaffKind : string
{
    agent = "agent",
    human = "human",
}

enum StaffStatus : string
{
    active = "active",
    paused = "paused", /// frozen: nothing of theirs runs
    retired = "retired",
}

enum SessionStatus : string
{
    queued = "queued",
    running = "running",
    idle = "idle",
    done = "done",
    failed = "failed",
}

enum TicketKind : string
{
    task = "task",
    epic = "epic",
    issue = "issue",
}

enum TicketStatus : string
{
    backlog = "backlog",
    open = "open",
    inProgress = "in_progress",
    blocked = "blocked",
    review = "review",
    signedOff = "signed_off",
    done = "done",
    cancelled = "cancelled",
}

enum Priority : string
{
    low = "low",
    normal = "normal",
    high = "high",
    urgent = "urgent",
}

enum ItemKind : string
{
    scope_ = "scope",
    risk = "risk",
    consideration = "consideration",
    check = "check",
}

enum ItemState : string
{
    open = "open",
    done = "done",
    struck = "struck",
}

enum ConversationKind : string
{
    chat = "chat",
    escalation = "escalation",
    decision = "decision",
}

enum ConversationStatus : string
{
    open = "open",
    concluded = "concluded", /// posting again reopens it
}

enum ProjectStatus : string
{
    active = "active",
    paused = "paused",
    complete = "complete",
}

enum Health : string
{
    green = "green",
    amber = "amber",
    red = "red",
}

/// The member of a text-valued enum that a caller's text names; fails with the choices when it names none.
E parse(E)(string text, string what) if (is(E == enum))
{
    import std.algorithm : map;
    import std.traits : EnumMembers;

    foreach (member; EnumMembers!E)
        if (cast(string) member == text) return member;
    fail(what ~ " must be one of " ~ [EnumMembers!E].map!(m => cast(string) m).join(", "));
}

struct Position
{
    PositionId id;
    string slug, title, description, role_prompt;
    string review_criteria = "[]"; /// JSON list of what every review of this role's work checks
    Nullable!PositionId reports_to;
    PositionKind kind;
    Nullable!string model;
    bool can_manage;
    Nullable!AccountId account_id;
    Nullable!string worker_models, worker_model_pairs, deleted_at;
    Nullable!ProjectId project_id;
    Nullable!long network; /// NULL inherits (on), 0 off, 1 on
    Nullable!CodexSandbox codex_sandbox; /// NULL inherits the host default
    Nullable!ExhaustionMigration exhaustion_migration; /// NULL is off
    bool cross_company_send; /// its agents may write to people in the companies this one is paired with

    /// Models a fresh worker in this role may be given, on whichever account offers them.
    string[] workerModels() const
    {
        import vibe.data.json : deserializeJson, parseJsonString;

        return worker_models.get("").length ? deserializeJson!(string[])(parseJsonString(worker_models.get)) : null;
    }

    /// The account and model pairs a fresh worker in this role may be given.
    WorkerModelPair[] workerPairs() const
    {
        import vibe.data.json : deserializeJson, parseJsonString;

        return worker_model_pairs.get("").length ? deserializeJson!(WorkerModelPair[])(parseJsonString(worker_model_pairs.get)) : null;
    }
}

/// One account and model a role's workers may run on. An empty model means the account's own default.
struct WorkerModelPair
{
    import vibe.data.serialization : embedNullable, optional;

    AccountId account_id;
    @optional string account; /// the account's name when the pair was saved
    @optional string model;
    @optional @embedNullable Nullable!string effort;
}

struct Staff
{
    StaffId id;
    string handle, name;
    long name_custom;
    StaffKind kind;
    Nullable!StaffId manager_id;
    StaffStatus status;
    Nullable!string persona, model;
    Nullable!AccountId account_id;
    Nullable!string effort;
    Nullable!long network; /// NULL takes the role's; 0 off, 1 on
    Nullable!CodexSandbox codex_sandbox; /// NULL takes the role's
    long broadcast_wake;
    Nullable!string admin_retired_at, deleted_at, start_error, start_error_at;
}

struct Session
{
    SessionId id;
    StaffId staff_id;
    Nullable!PositionId position_id;
    Nullable!string sdk_session_id;
    SessionStatus status;
    long private_broadcast;
    Nullable!string prompt, home_dir;
    Nullable!TicketId ticket_id;
    long turns;
    double cost_usd = 0;
    long end_requested, keep_home;
    Nullable!string home_removed_at, summary, error, model;
    Nullable!AccountId account_id;
    Nullable!string runtime;
    string updated_at;
    Nullable!string usage_mark;
    string prompt_convs, prompt_wake;
    long pause_now; /// a `PauseAsk`; 0 when no pause is wanted of the turn in progress
    Nullable!StaffId interrupt_by;
    Nullable!string ended_at, active_prompt, switch_json, effort;
    long first_prompt_state;
    string role_workdir_ids;
    Nullable!string network_told, workdirs_told, import_source, import_fork;
    Nullable!AccountId import_account_id;
    long import_pending;
    Nullable!string import_profile, launch_cwd, native_profile;
    long import_ancestor; /// a session met only as the history an imported one came from
}

/// In a query that names a ticket `t`: whether it waits on another ticket that is not finished.
enum UNFINISHED_DEPENDENCY = "EXISTS (SELECT 1 FROM ticket_deps d JOIN tickets prerequisite ON prerequisite.id=d.depends_on
  WHERE d.ticket_id=t.id AND prerequisite.status NOT IN ('done','cancelled'))";

struct Ticket
{
    TicketId id;
    TicketKind kind;
    Nullable!ProjectId project_id;
    Nullable!MilestoneId milestone_id;
    Nullable!TicketId parent_id;
    string title;
    Nullable!string label;
    string brief, now;
    TicketStatus status;
    Priority priority;
    StaffId created_by;
    Nullable!StaffId owner_id, assignee_id;
    Nullable!TicketId origin_ticket_id;
    Nullable!SessionId origin_session_id;
    Nullable!string due_at;
    string workdirs;
    Nullable!string result;
    string created_at, updated_at;
}

/// A scope, risk, consideration or check on a ticket or project.
struct Item
{
    ItemId id;
    Entity owner_type;
    long owner_id; /// a ticket's or a project's row, as `owner_type` says
    ItemKind kind;
    string text;
    ItemState state;
    Nullable!string outcome;
    Nullable!TicketId sub_ticket_id;
    Nullable!StaffId reviewer_id;
}

struct Conversation
{
    ConversationId id;
    string title, agenda;
    ConversationKind kind;
    ConversationStatus status;
    StaffId created_by;
    Nullable!string summary;
    string created_at, updated_at;
}

struct Project
{
    ProjectId id;
    string slug, name, description;
    Nullable!StaffId lead_id;
    ProjectStatus status;
    string now;
    Health health;
    string startup_guidance;
    string review_criteria = "[]"; /// JSON list of what every review of this project's work checks
    Nullable!StaffId merger_id; /// who merges its pull requests, where someone is recorded as doing so
}

struct KbArticle
{
    ArticleId id;
    string slug, title, body;
    long version_; /// column `version`
    StaffId created_by, updated_by;
    bool archived;
    string created_at, updated_at;
}

/// A deleted worker's tombstone is renamed to this prefix plus its id, and shown as "Deleted worker".
enum DELETED_HANDLE_PREFIX = "deleted-worker-", DELETED_WORKER_NAME = "Deleted worker";

enum LINE = 160, LOG_LINE = 240, KB_MAX = 8000, LABEL_MAX = 24;

/// Length in UTF-16 code units, which is what the Node backend's limits count.
size_t jsLength(string s)
{
    import std.utf : byUTF;

    size_t n;
    foreach (wchar _; s.byUTF!wchar) n++;
    return n;
}

/// The first `n` UTF-16 code units of a string, never splitting a code point.
string jsSlice(string s, size_t n)
{
    import std.utf : codeLength;

    size_t units, bytes;
    foreach (dchar c; s)
    {
        auto w = codeLength!wchar(c);
        if (units + w > n) break;
        units += w;
        bytes += codeLength!char(c);
    }
    return s[0 .. bytes];
}

/// A string as JavaScript's JSON.stringify writes it.
string jsQuote(string s)
{
    import std.array : appender;
    import std.format : formattedWrite;

    auto o = appender!string;
    o.put('"');
    foreach (char c; s)
        switch (c)
        {
        case '"': o.put(`\"`); break;
        case '\\': o.put(`\\`); break;
        case '\b': o.put(`\b`); break;
        case '\f': o.put(`\f`); break;
        case '\n': o.put(`\n`); break;
        case '\r': o.put(`\r`); break;
        case '\t': o.put(`\t`); break;
        default:
            if (c < 0x20) o.formattedWrite(`\u%04x`, cast(int) c);
            else o.put(c);
        }
    o.put('"');
    return o[];
}

/**
 * Scalars and arrays as JavaScript's JSON.stringify writes them, so a digest of the text matches the Node backend's.
 * Objects are refused: their key order here is not JavaScript's.
 */
string jsStringify(Json v)
{
    import std.algorithm : map;

    switch (v.type)
    {
    case Json.Type.null_, Json.Type.undefined: return "null";
    case Json.Type.bool_: return v.get!bool ? "true" : "false";
    case Json.Type.int_: return v.get!long.to!string;
    case Json.Type.string: return jsQuote(v.get!string);
    case Json.Type.array: return "[" ~ v.get!(Json[]).map!jsStringify.join(",") ~ "]";
    default: throw new Exception("jsStringify does not write this JSON type");
    }
}

private string collapse(string s)
{
    return s.replaceAll(ctRegex!`\s+`, " ").strip;
}

/// Normalise a tag: trimmed, lowercase, no leading '#', spaces as dashes.
string normTag(string t)
{
    auto s = t.strip.toLower;
    if (s.length && s[0] == '#') s = s[1 .. $];
    return s.replaceAll(ctRegex!`\s+`, "-");
}

/// A URL-safe slug of at most 60 characters.
string slugify(string s)
{
    auto t = s.toLower.replaceAll(ctRegex!`[^a-z0-9]+`, "-").replaceAll(ctRegex!`^-+|-+$`, "");
    if (t.length > 60) t = t[0 .. 60];
    return t.length ? t : "untitled";
}

/// One line of at most `n` characters, ending in an ellipsis when cut.
string excerpt(string s, size_t n = 280)
{
    auto t = collapse(s);
    return t.jsLength > n ? t.jsSlice(n) ~ "…" : t;
}

/// The date part of an ISO timestamp.
string day(Nullable!string iso)
{
    return iso.isNull ? "" : day(iso.get);
}

/// ditto
string day(string iso)
{
    return iso.length >= 10 ? iso[0 .. 10] : iso;
}

/// Enforce terseness: one line, bounded length.
string terse(string s, size_t max, string what)
{
    auto t = collapse(s);
    if (!t.length) fail(what ~ " cannot be empty");
    if (t.jsLength > max)
        fail(what ~ " must be one terse line (max " ~ max.to!string ~ " chars, got " ~ t.jsLength.to!string
            ~ "). Put detail on the ticket, in a conversation or in the vault, and link it.");
    return t;
}

bool closed(TicketStatus status)
{
    return status == TicketStatus.done || status == TicketStatus.cancelled;
}

/// The index line for a memory: its summary, else the body's first non-empty line, collapsed and cut to one line.
string memorySummary(string summary, string value)
{
    if (summary.strip.length) return summary.strip;
    string first;
    foreach (line; value.split("\n"))
    {
        first = collapse(line);
        if (first.length) break;
    }
    return first.jsLength > LINE ? first.jsSlice(LINE - 1) ~ "…" : first;
}

/// What to show for a ticket next to a person: its label, else its title trimmed to a few words.
string shortLabel(string title, Nullable!string label)
{
    if (!label.isNull && label.get.length) return label.get;
    auto t = title.strip;
    return t.jsLength <= LABEL_MAX ? t : t.jsSlice(LABEL_MAX).replaceAll(ctRegex!`[\s:,;.-]+\S*$`, "") ~ "…";
}

/// A ticket's short label: 1–2 words shown beside people in the UI. Empty clears it.
Nullable!string ticketLabel(string s)
{
    auto t = collapse(s);
    if (!t.length) return Nullable!string.init;
    if (t.jsLength > LABEL_MAX || t.split(" ").length > 3)
        fail("Ticket label must be 1–2 words (max " ~ LABEL_MAX.to!string ~ ` chars), e.g. "back-nav"; got "` ~ t ~ `"`);
    return Nullable!string(t);
}

/// Parse "T-12", "#12", "12" or a number into a positive row ID.
long parseId(string reference)
{
    auto s = reference.strip.replaceAll(ctRegex!`^[A-Za-z]-?`, "").replaceAll(ctRegex!`^#`, "");
    if (!s.matchFirst(ctRegex!`^[0-9]+$`).empty)
    {
        try
        {
            auto n = s.to!long;
            if (n > 0) return n;
        }
        catch (Exception) {}
    }
    fail("Bad reference: " ~ reference);
}

/// ditto
long parseId(long reference)
{
    if (reference > 0) return reference;
    fail("Bad reference: " ~ reference.to!string);
}

unittest
{
    import std.exception : assertThrown, collectExceptionMsg;

    assert(normTag("  #Web UI ") == "web-ui");
    assert(slugify("Hello, World!") == "hello-world" && slugify("???") == "untitled");
    assert(excerpt("a  b\n c", 3) == "a b…" && excerpt("abc", 3) == "abc");
    assert(day("2026-12-19T17:36:31.221Z") == "2026-12-19" && day(Nullable!string.init) == "");
    assert(terse(" a \n b ", 10, "Note") == "a b");
    assert(collectExceptionMsg(terse("  ", 10, "Note")) == "Note cannot be empty");
    assertThrown!HeadcountError(terse("0123456789x", 10, "Note"));
    with (TicketStatus) assert(closed(done) && closed(cancelled) && !closed(open));
    assert(parse!Priority("high", "Priority") == Priority.high);
    assert(collectExceptionMsg(parse!Health("blue", "Health")) == "Health must be one of green, amber, red");
    assert(memorySummary(" s ", "body") == "s" && memorySummary("", "\n  first   line \nsecond") == "first line");
    assert(shortLabel("A fairly long ticket title here", Nullable!string.init) == "A fairly long ticket…");
    assert(shortLabel("Short", Nullable!string("lbl")) == "lbl");
    assert(ticketLabel(" back   nav ").get == "back nav" && ticketLabel(" ").isNull);
    assertThrown!HeadcountError(ticketLabel("one two three four"));
    assert(parseId("T-12") == 12 && parseId("#7") == 7 && parseId(" 3 ") == 3 && parseId("t9") == 9);
    assertThrown!HeadcountError(parseId("T-0"));
    assertThrown!HeadcountError(parseId("abc"));
    // Limits count UTF-16 units, so an astral character is two.
    assert(jsLength("a😀") == 3 && jsSlice("a😀b", 2) == "a" && jsSlice("a😀b", 3) == "a😀");
    assert(jsStringify(Json([Json(1), Json("a\"b\\</c>\n\x01é"), Json(null), Json(true), Json.emptyArray]))
        == `[1,"a\"b\\</c>\n\u0001é",null,true,[]]`);
}

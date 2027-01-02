/**
 * Access between companies: what one may ask of another, asked for by a manager of the one and granted by a
 * manager of the other. The steps are the same whether the two are on one server or on two.
 *
 * A company asks. The request lies with the other for up to a fortnight, and a manager there grants it or refuses
 * it. Either side can end it at any time. Sharing a server, or one person being signed in to both, gives no access.
 *
 * On one server that is all: the server knows both companies, and one transaction gives both their access.
 *
 * Another server is known only by what it says of itself, and a request can fall into other hands. So between
 * servers each side makes a key for the one request, and gives the other only its public half. Before access
 * begins each side has to have the other's key checked by a manager of its own: by reading the other server's own
 * record of the request while signed in there, or by a code that the other company's manager tells. Whoever
 * carries a request from one to the other proves nothing by it.
 *
 * Access then begins in one live exchange, over words both have just made up. The side that granted looks once
 * more whether everything stands and says it is ready; the side that asked looks at its own and commits; the side
 * that granted looks again and commits last. Nothing signed earlier counts for anything, so what has been
 * withdrawn, refused or has lapsed cannot be brought back with a saved answer.
 *
 * Before anything of a company's goes to another server, both show afresh that they hold their keys, and both say
 * that access is in use for the same agreement. A server put in another's place cannot, and is sent nothing.
 *
 * The side that has no public address connects to the one that has; when both have one, the side that granted does.
 *
 * All this is kept here, in a file of the server's own, and never in a company's database: a copy of a company
 * carries none, and a server that turns out to be a copy drops it all.
 */
module headcount.pairs;

import core.time : days, hours, minutes, seconds;
import std.algorithm : among, any, canFind, filter, startsWith;
import std.array : array, join, split;
import std.datetime.systime : Clock, SysTime;
import std.datetime.timezone : UTC;
import std.regex : ctRegex, matchFirst;
import std.string : strip, toLower;
import std.traits : FieldNameTuple;
import std.typecons : Nullable;

import d2sqlite3 : Database;
import vibe.data.json : Json, parseJsonString;

import headcount.company.types : fail, HeadcountError;
import headcount.db : parseTime, timestamp;
import headcount.forge.http : Answer, Ask, isPublic, NotPublic, Wire;
import headcount.signature : genuine, isKey, newKeys, signed, SIGNATURE_LENGTH;

/// What a company may be allowed to ask of another.
immutable string[] OPERATIONS = ["chat"];

/// A company as another one knows it: the two IDs that last, and what it is called.
struct Party
{
    string server; /// its server's ID
    string company; /// its own permanent ID
    string id; /// the ID that names it on its server
    string title;
}

/// Who does something for a company.
struct By
{
    long staff;
    string handle;
}

/// Access in use, as the company on this side has it. Keys are never part of this.
struct Pair
{
    string pair; /// the request it came from; the same on both sides
    string company; /// the permanent ID of the company on this side
    string name; /// what this company calls the other one
    string[] operations; /// what this company may ask of the other
    string[] allowed; /// what the other may ask of this one
    Party peer;
    bool local; /// the other company is on this server
    string trouble; /// why nothing passes just now, when this side connects and could not
}

/// A request and what has become of it, as the managers of one of the two companies see it. Keys are never part of this.
struct Access
{
    string request;
    string direction; /// asked or received
    string state; /// asked, pending, granted, active, refused, withdrawn, lapsed or ended
    string name; /// what this company calls the other one; empty until it has been said
    Party peer;
    string address; /// the public address of the other server; empty when it has none, or none is known yet
    bool local; /// the other company is on this server
    bool checked; /// this side knows the other for who it is
    string[] ours, theirs; /// what this company may ask of the other, and the other of this one
    string deadline, made_at, active_at, ended_at;
    string asked_by, granted_by, ended_by; /// people of this company by their handles; nobody else is named
    string[] missing; /// of: grant, check, their_check, live
    string code; /// what a manager here tells the other company's manager, while that is needed
    string code_until; /// when a setup by hand is over; empty where there is none
    string terms; /// stands for all that whoever grants is shown: a grant has to name it
    string crossed; /// the other company's own request for the same, if it asked as well
    string trouble; /// why nothing passes just now
}

/// What is handed from one server to the other: one text that only servers read, and who it is about.
struct Carried
{
    string record;
    Party self, other;
    string selfAddress, otherAddress;
}

/// Something one company asks of the other. The ID stays the same however often it is sent.
struct Command
{
    string id, operation;
    Json payload;
}

/// What uses access for one operation: it has commands to send, and takes those that arrive.
interface PairUser
{
    /// The commands waiting to go to the other company, oldest first, at most so many.
    Command[] waiting(const Pair pair, size_t most);
    /// The other side has taken a command: it need not go again. An ID that means nothing here is ignored.
    void taken(const Pair pair, string id);
    /// The other side will not take a command, and says why. An ID that means nothing here is ignored.
    void refused(const Pair pair, string id, string why);
    /// Take a command from the other side. Taking one a second time changes nothing. A `HeadcountError` refuses it for good.
    void take(const Pair pair, const Command command);
}

/// What one server answers another.
struct PeerAnswer
{
    int status;
    string text, proof;
}

/// Why something about access was refused: words for a person, and a fixed one for a program.
class AccessRefused : HeadcountError
{
    string code;

    this(string code, string msg, string file = __FILE__, size_t line = __LINE__)
    {
        super(msg, file, line);
        this.code = code;
    }
}

/// The header a request between servers is signed in, and its answer.
enum PROOF = "X-Headcount-Proof";
/// The header that names the request for access that one server asks another about, so that it can be turned away before it is read.
enum PAIR = "X-Headcount-Pair";
/// What a server is told that asked for something it may not have, whatever it was and whyever not.
enum PAIR_REFUSED = `{"error":"Access request refused."}`;

private enum TEXT = "hc_access_";
private enum LONGEST_RECORD = 8192;
private enum OVER = "That request is over. Ask again.";
private enum MISMATCH = "That is not the other company's record of this request.";
private enum WRONG_CODE = "That is not the code the other company's manager is shown.";
private enum NOT_MANAGER = "Only somebody who manages the company can do that.";
private enum NO_ADDRESS = "Neither server can be reached by the other. One of them needs a public https address.";
private enum CHANGED = "The request is no longer what you were shown. Look at it again first.";
private enum OPEN_FOR = 14.days, CLOCKS_DIFFER = 10.minutes, BY_HAND_FOR = 1.hours, READY_FOR = 60.seconds;
private enum POLL = 3.seconds, AFTER_FAILURE = 10.seconds, WAITING = 15.seconds, TELLING_FOR = 7.days, KEYS_KEPT_FOR = 30.days;
private enum BATCH = 32, MOST_OPEN = 20, MOST_CARRIED = 5;
private enum STORE_ID = 0x48435052;
private enum OPEN = "state IN ('asked','pending','granted','active')";
private enum SCHEMA = `
DROP TABLE IF EXISTS pairs;
CREATE TABLE IF NOT EXISTS access (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server TEXT NOT NULL, request TEXT NOT NULL, company TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL CHECK(role IN ('asks','grants')),
  state TEXT NOT NULL CHECK(state IN ('asked','pending','granted','active','refused','withdrawn','lapsed','ended')),
  ours TEXT NOT NULL, theirs TEXT NOT NULL,
  peer_server TEXT NOT NULL, peer_company TEXT NOT NULL, peer_id TEXT NOT NULL DEFAULT '', peer_title TEXT NOT NULL DEFAULT '',
  own_address TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '',
  secret TEXT NOT NULL DEFAULT '', own_key TEXT NOT NULL DEFAULT '', peer_key TEXT NOT NULL DEFAULT '',
  setup TEXT NOT NULL DEFAULT '', setup_until TEXT NOT NULL DEFAULT '',
  checked_by INTEGER NOT NULL DEFAULT 0,
  peer_state TEXT NOT NULL DEFAULT '', peer_checked INTEGER NOT NULL DEFAULT 0, confirmed INTEGER NOT NULL DEFAULT 0,
  asked_by INTEGER NOT NULL DEFAULT 0, asked_name TEXT NOT NULL DEFAULT '',
  granted_by INTEGER NOT NULL DEFAULT 0, granted_name TEXT NOT NULL DEFAULT '',
  courier INTEGER NOT NULL DEFAULT 0, crossed TEXT NOT NULL DEFAULT '', told INTEGER NOT NULL DEFAULT 1,
  deadline TEXT NOT NULL, made_at TEXT NOT NULL,
  active_at TEXT NOT NULL DEFAULT '', ended_at TEXT NOT NULL DEFAULT '', ended_by TEXT NOT NULL DEFAULT '',
  UNIQUE (request, company)
);`;

private string secret() => newKeys().secret;

// What a message between servers is signed over: what it is, the request it belongs to, and what has gone before it.
private string signing(string kind, string request, string context, string body) => ["headcount access 1", kind, request, context, body].join("\n");

// What both have said so far in a live exchange: the word of the side that connects, the other's, and the agreement.
private string both(string connecting, string connected, string agreement) => [connecting, connected, agreement].join(" ");

private string digest(string[] parts...)
{
    import std.digest : LetterCase, toHexString;
    import std.digest.sha : sha256Of;

    return sha256Of(parts.join("\n")).toHexString!(LetterCase.lower).idup;
}

// What one manager tells the other. It is the same on both servers only when both hold the same two keys for the
// same agreement. All it is made of can be seen by others, so it is long enough that no other agreement can be found
// that has the same.
private string codeOf(string agreement, string role)
{
    import std.digest.sha : sha256Of;

    enum LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // none that is easily taken for another
    const bytes = sha256Of("code\n" ~ role ~ "\n" ~ agreement);
    char[] code;
    foreach (i; 0 .. 16)
    {
        if (i && i % 4 == 0) code ~= '-';
        code ~= LETTERS[bytes[i] & 31];
    }
    return code.idup;
}

// A code as typed, without what does not matter in it.
private string plainCode(string typed)
{
    import std.ascii : toUpper;

    char[] plain;
    foreach (char c; typed)
        if (c != '-' && c != ' ') plain ~= toUpper(c);
    return plain.idup;
}

// Whether two texts are the same, in a time that does not tell how alike they are.
private bool same(string a, string b)
{
    if (a.length != b.length) return false;
    ubyte differing;
    foreach (i; 0 .. a.length) differing |= a[i] ^ b[i];
    return differing == 0;
}

// A text field of a JSON object; null when there is none.
private string str(const Json j, string key)
{
    if (j.type != Json.Type.object) return null;
    const value = j[key];
    return value.type == Json.Type.string ? value.get!string : null;
}

// What another server calls its company is kept to a length worth showing, and to one line.
private string shown(string name)
{
    import std.conv : to;
    import std.uni : isControl;

    string kept;
    size_t n;
    foreach (dchar c; name)
    {
        if (n++ == 100) break;
        kept ~= isControl(c) ? " " : c.to!string;
    }
    return kept.strip;
}

// Whether a field of a JSON object says yes.
private bool yes(const Json j, string key)
{
    if (j.type != Json.Type.object) return false;
    const value = j[key];
    return value.type == Json.Type.bool_ && value.get!bool;
}

private Json asJson(const Command[] commands)
{
    Json[] list;
    foreach (c; commands) list ~= Json(["id": Json(c.id), "operation": Json(c.operation), "payload": cast() c.payload]);
    return Json(list);
}

private Json asJson(const string[] words)
{
    Json[] list;
    foreach (w; words) list ~= Json(w);
    return Json(list);
}

private string[] listed(string words) => words.length ? words.split(",") : null;

private bool over(string state) => state == "refused" || state == "withdrawn" || state == "lapsed" || state == "ended";

/// The address other servers can reach a server at, when it is one that they can: `https`, and no number that leads to this machine or a private network. Empty
/// otherwise. What a name stands for is looked at whenever this server connects.
string publicAddress(string address)
{
    import std.conv : to;

    auto m = address.matchFirst(ctRegex!`^https://([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::[1-9][0-9]{0,4})?$`);
    if (m.empty) return "";
    const host = m[1];
    const parts = host.split(".");
    if (parts[$ - 1] == "localhost") return "";
    // One that ends in a number is an address itself, and is taken only as it is commonly written.
    if (parts[$ - 1].matchFirst(ctRegex!`^([0-9]+|0x[0-9a-f]*)$`).empty) return address;
    ubyte[] number;
    foreach (part; parts)
    {
        if (part.matchFirst(ctRegex!`^(0|[1-9][0-9]{0,2})$`).empty || part.to!uint > 255) return "";
        number ~= part.to!ubyte;
    }
    return parts.length == 4 && isPublic(number) ? address : "";
}

// One side of a request, as a record has it.
private struct Side
{
    Party party;
    string address, key;
}

// What a server says of a request, for the other to compare with what it holds.
private struct Record
{
    string request, role, state, deadline, setup, until;
    Side asks, grants;
    string asked, given; // what the company that asks may do, and what the one that grants may
}

// Read a record. What does not look exactly like one is refused as a whole.
private Record parsed(string text)
{
    enum UNREADABLE = "That is not a request for access.";
    static bool named(string s) => !s.matchFirst(ctRegex!`^[A-Za-z0-9._-]{1,64}$`).empty;
    static bool dated(string s)
    {
        const at = parseTime(s);
        return !at.isNull && at.get.timestamp == s;
    }

    Record r;
    bool good;
    try
    {
        const j = text.length <= LONGEST_RECORD ? parseJsonString(text) : Json(null);
        Side side(string which)
        {
            const s = j[which];
            return Side(Party(s.str("server"), s.str("company"), shown(s.str("id")), shown(s.str("title"))), s.str("address"), s.str("key"));
        }

        string allowed(string which)
        {
            string[] words;
            foreach (i; 0 .. j["permissions"][which].length) words ~= j["permissions"][which][i].get!string;
            return arranged(words);
        }

        if (j.type == Json.Type.object && j["v"].type == Json.Type.int_ && j["v"].get!long == 1)
        {
            r = Record(j.str("request"), j.str("role"), j.str("state"), j.str("deadline"), j.str("setup"), j.str("until"), side("asks"), side("grants"), allowed("asks"), allowed("grants"));
            good = isRequest(r.request) && (r.role == "asks" || r.role == "grants") && dated(r.deadline) && r.state.length
                && (r.setup.length ? isRequest(r.setup) && dated(r.until) : !r.until.length);
            foreach (s; [r.asks, r.grants])
                good = good && named(s.party.server) && named(s.party.company) && (!s.key.length || isKey(s.key)) && (!s.address.length || publicAddress(s.address) == s.address);
            good = good && (r.role == "asks" ? r.asks : r.grants).key.length;
        }
    }
    catch (Exception) good = false;
    if (!good) throw new AccessRefused("mismatch", UNREADABLE);
    return r;
}

private bool isRequest(string id) => !id.matchFirst(ctRegex!`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`).empty;

// What is asked for, in one order and with nothing else in it.
private string arranged(const string[] asked)
{
    string[] known;
    foreach (o; OPERATIONS)
        if (asked.canFind(o)) known ~= o;
    if (known.length != asked.length) fail("Access can be given for: " ~ OPERATIONS.join(", ") ~ ".");
    return known.join(",");
}

final class Pairs
{
    /// How another server is reached. Null where none can be: access on this server still works.
    Wire wire;
    /// Where this server is reached. Only a public address is ever given to another server.
    string address;
    /// A company of this server, by its permanent ID; a `Party` with no ID when there is none.
    Party delegate(string company) party;
    /// Whether somebody manages a company now. Where nobody can say, nobody does.
    bool delegate(string company, long staff) manages;
    /// Told when something about a request has changed for a company: what, as an event type and a line for its managers, or neither, and whether they have still to answer it.
    void delegate(string company, string request, string type, string line, bool asked) told;
    /// The time. Tests put their own in its place.
    SysTime delegate() clock;
    /// How work that waits for another server is done apart from the caller. Done in place when null.
    void delegate(void delegate() work) aside;
    /// What takes and sends the commands of an operation for a company that `use` was not told of: one founded since, say. May be null.
    PairUser delegate(string company, string operation) find;

    private Database db;
    private bool closed;
    private string server;
    private PairUser[string] users;
    // A live exchange that another server has begun: the words of both, what it is about, and until when it may go on.
    private static struct Greeted
    {
        string theirs, mine, agreement;
        SysTime until;
        bool ready; // this side granted, and has said that it is ready
    }

    private Greeted[long] greeted;
    // What has arrived from another company and still has to be said so.
    private static struct Owed
    {
        string[] taken;
        string[2][] refused;
    }

    private Owed[long] owed;
    // When this side next connects for a request, and what became of the last time. After one that failed it does not hurry.
    private static struct Next
    {
        SysTime at;
        bool failed;
        string trouble;
    }

    private Next[long] next;
    private bool[long] busy;
    private static struct News
    {
        string company, request, type, line;
    }

    private News[] news;
    private bool inside; // a transaction, whose news is told when it is through

    /// Open what a server keeps. What another server kept there is dropped: this one is then a copy, and no party to it.
    this(string path, string server)
    {
        import std.conv : to;

        import headcount.web.signin : SignIn;

        this.server = server;
        clock = () => Clock.currTime(UTC());
        SignIn.makePrivate(path, "The pairs database");
        db = Database(path);
        scope (failure) db.close();
        db.run("PRAGMA busy_timeout=5000");
        const id = db.execute("PRAGMA application_id").oneValue!long;
        if (id != STORE_ID && (id != 0 || !db.execute("SELECT 1 FROM sqlite_schema LIMIT 1").empty))
            throw new HeadcountError("The pairs database path points to a different SQLite application.");
        if (id == 0) db.run("PRAGMA application_id=" ~ (cast(long) STORE_ID).to!string);
        db.run(SCHEMA);
        db.execute("DELETE FROM access WHERE server<>?", server);
    }

    /// The ID of the server all this is kept for.
    string serverId() const => server;

    /// The address other servers can reach this one at; empty when there is none.
    string ownAddress() const => publicAddress(address);

    void close()
    {
        if (closed) return;
        closed = true;
        db.close();
    }

    /// Say what takes and sends the commands of one operation for a company.
    void use(string company, string operation, PairUser user)
    {
        users[company ~ "\n" ~ operation] = user;
    }

    /// The access in use between a company and one other, if there is any.
    Nullable!Pair between(string company, string peerServer, string peerCompany)
    {
        auto found = rows("company=?2 AND peer_server=?3 AND peer_company=?4 AND state='active'", company, peerServer, peerCompany);
        return found.length ? Nullable!Pair(inUse(found[0])) : Nullable!Pair.init;
    }

    /// The access in use with the company that one calls by a name, if there is any.
    Nullable!Pair named(string company, string name)
    {
        auto found = rows("company=?2 AND name=?3 AND state='active'", company, name.toLower);
        return found.length ? Nullable!Pair(inUse(found[0])) : Nullable!Pair.init;
    }

    // ── what is kept ──

    // Each field is the column of that name.
    private static struct Row
    {
        long id;
        string request, company, name, role, state, ours, theirs, peer_server, peer_company, peer_id, peer_title;
        string own_address, address; // where each server can be reached; empty where it cannot
        string secret, own_key, peer_key;
        string setup, setup_until; // the setup by hand that is under way, and the end of its hour
        string peer_state; // what the other side last said of itself
        string asked_name, granted_name, crossed, deadline, made_at, active_at, ended_at, ended_by;
        long checked_by, asked_by, granted_by, courier;
        long peer_checked, confirmed, told;

        bool asks() const => role == "asks";
    }

    // The library stores a text that was never set as NULL, which no column takes.
    private auto execute(Args...)(string sql, Args args)
    {
        foreach (ref arg; args)
            static if (is(typeof(arg) == string))
                if (arg is null) arg = "";
        return db.execute(sql, args);
    }

    private Row[] rows(Args...)(string where, Args args)
    {
        enum COLUMNS = [FieldNameTuple!Row].join(",");
        Row[] list;
        foreach (r; execute("SELECT " ~ COLUMNS ~ " FROM access WHERE server=?1 AND " ~ where ~ " ORDER BY id", server, args))
        {
            Row row;
            foreach (i, field; FieldNameTuple!Row) __traits(getMember, row, field) = r.peek!(typeof(__traits(getMember, row, field)))(i);
            list ~= row;
        }
        return list;
    }

    private Row again(long id) => rows("id=?2", id)[0];

    private T transaction(T)(scope T delegate() work)
    {
        db.run("BEGIN IMMEDIATE");
        inside = true;
        scope (failure)
        {
            inside = false;
            news = null;
            db.run("ROLLBACK");
        }
        static if (is(T == void)) work();
        else auto result = work();
        db.run("COMMIT");
        inside = false;
        tell();
        static if (!is(T == void)) return result;
    }

    private void say(const Row r, string type = null, string line = null)
    {
        news ~= News(r.company, r.request, type, line);
        if (!inside) tell();
    }

    // Never lets a listener's trouble become that of what it is told of.
    private void tell()
    {
        auto now = news;
        news = null;
        if (told !is null)
            foreach (n; now)
                try told(n.company, n.request, n.type, n.line, rows("request=?2 AND company=?3 AND role='grants' AND state='asked'", n.request, n.company).length != 0);
                catch (Exception) {}
    }

    private Pair inUse(const Row r)
    {
        Pair p = {pair: r.request, company: r.company, name: r.name, operations: listed(r.ours), allowed: listed(r.theirs),
            peer: Party(r.peer_server, r.peer_company, r.peer_id, r.peer_title), local: r.peer_server == server};
        if (auto n = r.id in next) p.trouble = n.trouble;
        return p;
    }

    // Everything the two sides have to agree on, as one short text: if anything of it differs, this does. Empty while a key is missing.
    private string agreement(const Row r)
    {
        const local = r.peer_server == server;
        if (!local && (!r.own_key.length || !r.peer_key.length)) return null;
        static string or(string s) => s.length ? s : "none";
        string[] first = ["headcount access 1", r.request, r.deadline];
        string[] mine = [r.role, server, r.company, or(r.own_key), or(r.own_address), r.ours];
        string[] other = [r.asks ? "grants" : "asks", r.peer_server, r.peer_company, or(r.peer_key), or(r.address), r.theirs];
        string[] last = [local ? "none" : connects(r) ? r.role : r.asks ? "grants" : "asks", or(r.setup), or(r.setup_until)];
        return digest(first ~ (r.asks ? mine ~ other : other ~ mine) ~ last);
    }

    // All that a manager is shown before checking or granting, as one short text.
    private string termsOf(const Row r) => digest("terms", agreement(r), r.state, vouched(r) ? "checked" : "claimed");

    // Whether this side is the one that connects: the one that cannot be reached does, and of two that can, the one that grants.
    private static bool connects(const Row r) => r.address.length && (!r.own_address.length || !r.asks);

    // Whether this side may connect now. It goes only to an address that a manager here has approved, by a check or by a grant.
    private bool calls(const Row r)
    {
        if (r.peer_server == server || !connects(r) || !r.peer_key.length || !r.secret.length) return false;
        if (over(r.state)) return !r.told;
        return r.checked_by != 0 || (!r.asks && r.state != "asked");
    }

    private Access view(const Row r)
    {
        Access a = {request: r.request, direction: r.asks ? "asked" : "received", state: r.state, name: r.name,
            peer: Party(r.peer_server, r.peer_company, r.peer_id, r.peer_title), address: r.address, local: r.peer_server == server,
            ours: listed(r.ours), theirs: listed(r.theirs), deadline: r.deadline, made_at: r.made_at, active_at: r.active_at, ended_at: r.ended_at,
            asked_by: r.asked_name, granted_by: r.granted_name, ended_by: r.ended_by, crossed: r.crossed};
        a.checked = a.local || vouched(r);
        if (a.local)
        {
            const known = party is null ? Party.init : party(r.peer_company);
            if (known.company.length) a.peer = known;
        }
        if (over(r.state)) return a;
        const stands = managedBy(r.company, r.asks ? r.asked_by : r.granted_by);
        const granted = r.asks ? r.peer_state.among("pending", "granted", "active") != 0 : r.state != "asked" && stands;
        const knownThere = a.local || r.peer_checked || r.peer_state.among("granted", "active");
        if (!granted && r.state != "active") a.missing ~= "grant";
        if (!a.checked) a.missing ~= "check";
        if (!knownThere) a.missing ~= "their_check";
        if (!a.missing.length && (r.state != "active" || (!a.local && !r.confirmed))) a.missing = ["live"];
        a.code_until = r.setup_until;
        // A code is for a manager who cannot look at this server's own record: in a setup by hand, or when only the one here could look at theirs.
        if (!a.local && !knownThere && (r.setup.length || (!r.asks && r.state == "granted"))) a.code = codeOf(agreement(r), r.role);
        a.terms = termsOf(r);
        if (!a.crossed.length)
            foreach (o; rows("company=?2 AND peer_server=?3 AND peer_company=?4 AND role<>?5 AND " ~ OPEN, r.company, r.peer_server, r.peer_company, r.role)) a.crossed = o.request;
        if (auto n = r.id in next) a.trouble = n.trouble;
        if (over(r.peer_state)) a.trouble = "A server that says it is the other company's answers that the request is over. Ask them, and withdraw it if that is so.";
        if (r.asks && r.state == "asked" && !stands) a.trouble = "Whoever asked no longer manages your company. Withdraw the request and ask again.";
        return a;
    }

    /// Every request a company has made or been sent, the oldest first, with those in use and those that are over.
    Access[] list(string company)
    {
        tidy(company);
        Access[] every;
        foreach (r; rows("company=?2", company)) every ~= view(r);
        return every;
    }

    private Party own(string company)
    {
        auto us = party is null ? Party.init : party(company);
        if (!us.company.length) fail("This server has no such company.");
        return us;
    }

    private void managed(string company, By by)
    {
        if (!managedBy(company, by.staff)) throw new AccessRefused("not_manager", NOT_MANAGER);
    }

    // Whether a manager here has checked who the other side is, and still is one.
    private bool vouched(const Row r) => managedBy(r.company, r.checked_by);

    private bool managedBy(string company, long staff) => staff != 0 && manages !is null && manages(company, staff);

    // One side's row of a request that is not over.
    private Row mine(string company, string request)
    {
        tidy(company);
        auto found = rows("request=?2 AND company=?3", request, company);
        if (!found.length) fail("No such request.");
        if (over(found[0].state)) throw new AccessRefused("over", OVER);
        return found[0];
    }

    // A name is what a company's people write before the colon to mean the other one: not its own, and nobody else's. One that was not chosen is made from the other's ID.
    private string nameFor(const Party us, string chosen, string otherwise, long except = 0)
    {
        bool taken(string name) => name == us.id.toLower || rows("company=?2 AND name=?3 AND id<>?4 AND " ~ OPEN, us.company, name, except).length != 0;
        chosen = chosen.strip.toLower;
        if (chosen.length)
        {
            if (chosen.matchFirst(ctRegex!`^[a-z0-9][a-z0-9._-]{0,63}$`).empty)
                fail("A name is what your people write before the colon to mean the other company. Use letters, digits, dots, dashes and underscores, at most 64.");
            if (chosen == us.id.toLower) fail("Choose a name that is not your own company's ID.");
            if (taken(chosen)) fail("You already call another company " ~ chosen ~ ". Choose another name.");
            return chosen;
        }
        import std.ascii : isAlphaNum;
        import std.conv : to;

        string base;
        foreach (char c; otherwise.toLower)
            if (c < 0x80 && (isAlphaNum(c) || (base.length && (c == '.' || c == '_' || c == '-'))) && base.length < 56) base ~= c;
        if (!base.length) base = "company";
        string name = base;
        for (size_t n = 2; taken(name); n++) name = base ~ "-" ~ n.to!string;
        return name;
    }

    // ── what time does ──

    // Bring a company's rows up to the time: what has lapsed is over, and a setup by hand whose hour is over has to begin anew.
    private void tidy(string company)
    {
        const at = clock().timestamp;
        foreach (r; rows("company=?2 AND state IN ('asked','pending','granted') AND deadline<=?3", company, at))
        {
            finish(r, "lapsed", "time");
            say(r);
        }
        foreach (r; rows("company=?2 AND state IN ('asked','pending','granted') AND setup_until<>'' AND setup_until<=?3", company, at))
        {
            // Nothing of the old setup is good any more: neither the checks, the codes and the grant nor the key.
            if (r.asks) execute("UPDATE access SET setup='', setup_until='', peer_key='', checked_by=0, peer_checked=0, peer_state='' WHERE id=?", r.id);
            else
            {
                const keys = newKeys();
                execute(`UPDATE access SET state='asked', setup='', setup_until='', secret=?, own_key=?, checked_by=0, peer_checked=0, granted_by=0, granted_name='' WHERE id=?`,
                    keys.secret, keys.open, r.id);
            }
            greeted.remove(r.id);
            next.remove(r.id);
            say(r);
        }
        // This side committed to a setup, and the other never said that it had: it can no longer, and what it begins next is another.
        foreach (r; rows("company=?2 AND role='asks' AND state='active' AND confirmed=0 AND setup_until<>'' AND setup_until<=?3", company, (clock() - CLOCKS_DIFFER).timestamp))
        {
            finish(r, "ended", "time");
            say(r);
        }
        // A server that could not be told for a week is asked no more. One that connects here may still ask what became of it, for a while.
        execute("UPDATE access SET told=1, secret='' WHERE server=? AND company=? AND told=0 AND ended_at<>'' AND ended_at<=?", server, company, (clock() - TELLING_FOR).timestamp);
        execute("UPDATE access SET secret='' WHERE server=? AND company=? AND secret<>'' AND ended_at<>'' AND ended_at<=?", server, company, (clock() - KEYS_KEPT_FOR).timestamp);
    }

    // A request is over, for good. A side that connects, and may, has still to say so to the other.
    private void finish(const Row r, string state, string by, bool known = false)
    {
        const telling = !known && calls(r);
        execute("UPDATE access SET state=?, ended_at=?, ended_by=?, told=? WHERE id=?", state, clock().timestamp, by, telling ? 0 : 1, r.id);
        greeted.remove(r.id);
        owed.remove(r.id);
        next.remove(r.id);
    }

    // The other side says that it is over.
    private void finishedThere(const Row r, string state)
    {
        finish(r, state == "lapsed" || (state == "refused" && r.asks) || (state == "withdrawn" && !r.asks) ? state : "ended", "the other company", true);
        sayOver(r, state);
    }

    private void sayOver(const Row r, string state)
    {
        const who = calledBy(r);
        if (state == "lapsed") say(r);
        else if (r.asks && state == "refused") say(r, "access.refused", who ~ " refused your company's request for access.");
        else if (!r.asks && state == "withdrawn") say(r, "access.ended", who ~ " withdrew its request for access to your company.");
        else say(r, "access.ended", who ~ " ended the access between it and your company.");
    }

    // The other company in a line to this one's managers. Another server's word for it is marked as no more than that until it has been checked.
    private string calledBy(const Row r)
    {
        const known = r.peer_server == server && party !is null ? party(r.peer_company) : Party.init;
        const title = known.company.length ? known.title : r.peer_title.length ? r.peer_title : r.name.length ? r.name : "Another company";
        return r.peer_server == server || r.checked_by ? title : title ~ " (not yet checked)";
    }

    // Two companies have one access between them. Whatever else was asked between them is over once one is in use.
    private void settled(const Row r)
    {
        foreach (o; rows("company=?2 AND peer_server=?3 AND peer_company=?4 AND id<>?5 AND " ~ OPEN, r.company, r.peer_server, r.peer_company, r.id))
        {
            finish(o, o.asks ? "withdrawn" : "refused", "another request");
            execute("UPDATE access SET crossed=? WHERE id=?", r.request, o.id);
            say(o);
        }
    }

    // ── asking ──

    /**
     * Ask for access to a company, for whoever manages one of this server's. The other is named by its two lasting
     * IDs; `them.server` empty means this server. Asked again, or when the other has asked for the same already, the
     * request that is there is answered and `again` is set. On this server the request is laid before the other at once.
     */
    Access ask(string company, By by, Party them, const string[] ours, const string[] theirs, string name, out bool again)
    {
        import std.uuid : randomUUID;

        const us = own(company);
        managed(company, by);
        if (!them.server.length) them.server = server;
        if (them.server.matchFirst(ctRegex!`^[A-Za-z0-9._-]{1,64}$`).empty || them.company.matchFirst(ctRegex!`^[A-Za-z0-9._-]{1,64}$`).empty)
            fail("Name the company by its server's ID and its own permanent ID.");
        const local = them.server == server;
        if (local && them.company == us.company) fail("A company needs no access to itself.");
        const known = local ? own(them.company) : Party.init;
        const mayWe = arranged(ours), mayThey = arranged(theirs);
        if (!mayWe.length && !mayThey.length) fail("Say what access to ask for.");
        if (listed(mayWe).canFind("chat") != listed(mayThey).canFind("chat")) fail("A chat goes both ways: ask for it in both directions.");
        tidy(us.company);
        if (local) tidy(them.company);
        bool repeated;
        const id = transaction({
            foreach (r; rows("company=?2 AND peer_server=?3 AND peer_company=?4 AND " ~ OPEN, us.company, them.server, them.company))
            {
                if (r.ours != mayWe || r.theirs != mayThey)
                    throw new AccessRefused("open_request", "There is already a request between these two companies for something else. End that one first.");
                repeated = true;
                return r.id;
            }
            if (rows("company=?2 AND role='asks' AND state='asked'", us.company).length >= MOST_OPEN
                || (local && rows("company=?2 AND role='grants' AND state<>'active' AND " ~ OPEN, them.company).length >= MOST_OPEN))
                throw new AccessRefused("limit", "Too many requests are waiting for an answer.");
            const called = name.strip.length || known.id.length ? nameFor(us, name, known.id) : "";
            const request = randomUUID().toString, at = clock().timestamp, until = (clock() + OPEN_FOR).timestamp;
            const keys = local ? typeof(newKeys()).init : newKeys();
            execute(`INSERT INTO access (server,request,company,name,role,state,ours,theirs,peer_server,peer_company,peer_id,peer_title,own_address,secret,own_key,asked_by,asked_name,deadline,made_at)
                VALUES (?,?,?,?,'asks','asked',?,?,?,?,?,?,?,?,?,?,?,?,?)`, server, request, us.company, called, mayWe, mayThey, them.server, them.company, known.id, known.title,
                local ? "" : ownAddress, keys.secret, keys.open, by.staff, by.handle, until, at);
            long made = db.lastInsertRowid;
            say(this.again(made));
            if (local)
            {
                execute(`INSERT INTO access (server,request,company,role,state,ours,theirs,peer_server,peer_company,peer_id,peer_title,deadline,made_at)
                    VALUES (?,?,?,'grants','asked',?,?,?,?,?,?,?,?)`, server, request, them.company, mayThey, mayWe, server, us.company, us.id, us.title, until, at);
                const there = this.again(db.lastInsertRowid);
                say(there, "access.asked", calledBy(there) ~ " asks for access to your company: " ~ listed(there.theirs).join(", ") ~ ".");
            }
            return made;
        });
        again = repeated;
        return view(this.again(id));
    }

    // This side's own record of a request, as another server reads it.
    private string recordOf(const Row r)
    {
        const us = own(r.company);
        auto here = Json(["server": Json(server), "company": Json(us.company), "id": Json(us.id), "title": Json(us.title), "address": Json(r.own_address), "key": Json(r.own_key)]);
        auto there = Json(["server": Json(r.peer_server), "company": Json(r.peer_company), "address": Json(r.address), "key": Json(r.peer_key)]);
        return Json(["v": Json(1), "request": Json(r.request), "role": Json(r.role), "state": Json(r.state), "deadline": Json(r.deadline), "setup": Json(r.setup),
            "until": Json(r.setup_until), "asks": r.asks ? here : there, "grants": r.asks ? there : here,
            "permissions": Json(["asks": asJson(listed(r.asks ? r.ours : r.theirs)), "grants": asJson(listed(r.asks ? r.theirs : r.ours))])]).toString;
    }

    /// What one of a company's people carries of a request to the other server, or reads for a check there. Nothing in it is secret.
    Carried carried(string company, string request)
    {
        tidy(company);
        auto found = rows("request=?2 AND company=?3", request, company);
        if (!found.length) fail("No such request.");
        const r = found[0];
        if (r.peer_server == server) throw new AccessRefused("same_server", "Both companies are on this server: nothing has to be carried.");
        return Carried(recordOf(r), own(company), Party(r.peer_server, r.peer_company, r.peer_id, r.peer_title), r.own_address, r.address);
    }

    /// The same as one piece of text, to be given to the other company's manager by hand.
    string text(string company, By by, string request)
    {
        import std.base64 : Base64URLNoPadding;
        import std.string : representation;

        managed(company, by);
        mine(company, request);
        return TEXT ~ Base64URLNoPadding.encode(carried(company, request).record.representation).idup;
    }

    /**
     * Lay another company's request before one of this server's. Whoever belongs to the company may: it allows
     * nothing, and proves nothing about who asks. Delivered again it is the same request with the same deadline.
     * Says whether it lies here now; it does not when this company has itself asked for the same and that goes first.
     */
    bool deliver(string company, By courier, string record)
    {
        const us = own(company);
        const rec = parsed(record);
        if (rec.asks.party.server == server) throw new AccessRefused("same_server", "Both companies are on this server: ask for access here.");
        if (rec.role != "asks" || rec.grants.party.server != server || rec.grants.party.company != us.company)
            throw new AccessRefused("mismatch", "This request is for another company.");
        const deadline = parseTime(rec.deadline).get;
        tidy(us.company);
        auto known = rows("request=?2 AND company=?3", rec.request, us.company);
        if (known.length)
        {
            const r = known[0];
            if (r.asks || r.peer_server != rec.asks.party.server || r.peer_company != rec.asks.party.company || r.peer_key != rec.asks.key || r.address != rec.asks.address
                || r.deadline != rec.deadline || r.theirs != rec.asked || r.ours != rec.given) throw new AccessRefused("mismatch", MISMATCH);
            if (over(r.state) && r.ended_by != "another request") throw new AccessRefused("over", OVER);
            return !over(r.state);
        }
        if (rec.state != "asked" || deadline <= clock() || deadline > clock() + OPEN_FOR + CLOCKS_DIFFER) throw new AccessRefused("over", OVER);
        if (!rec.asks.address.length && !ownAddress.length) throw new AccessRefused("no_address", NO_ADDRESS);
        return transaction({
            string first; // this company's own request for the same, when it goes before this one
            foreach (r; rows("company=?2 AND peer_server=?3 AND peer_company=?4 AND " ~ OPEN, us.company, rec.asks.party.server, rec.asks.party.company))
            {
                if (r.state == "active" || (!r.asks && (r.state != "asked" || r.checked_by)))
                    throw new AccessRefused("open_request", "There is already a request between these two companies. End that one first.");
                if (!r.asks)
                {
                    // Nobody has looked into the one that lies here, and this one is newer.
                    finish(r, "refused", "another request");
                    execute("UPDATE access SET crossed=? WHERE id=?", rec.request, r.id);
                    say(r);
                }
                else if (r.ours == rec.given && r.theirs == rec.asked)
                {
                    // Both asked for the same at once. On both servers the lower ID stays and the other is over.
                    if (r.request < rec.request) first = r.request;
                    else
                    {
                        finish(r, "withdrawn", "another request");
                        execute("UPDATE access SET crossed=? WHERE id=?", rec.request, r.id);
                        say(r);
                    }
                }
            }
            if (rows("company=?2 AND role='grants' AND state<>'active' AND " ~ OPEN, us.company).length >= MOST_OPEN
                || rows("company=?2 AND role='grants' AND state<>'active' AND courier=?3 AND " ~ OPEN, us.company, courier.staff).length >= MOST_CARRIED)
                throw new AccessRefused("limit", "Too many requests are waiting for an answer.");
            const keys = newKeys();
            execute(`INSERT INTO access (server,request,company,role,state,ours,theirs,peer_server,peer_company,peer_id,peer_title,own_address,address,secret,own_key,peer_key,courier,deadline,made_at)
                VALUES (?,?,?,'grants','asked',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, server, rec.request, us.company, rec.given, rec.asked, rec.asks.party.server, rec.asks.party.company,
                rec.asks.party.id, rec.asks.party.title, ownAddress, rec.asks.address, keys.secret, keys.open, rec.asks.key, courier.staff, rec.deadline, clock().timestamp);
            const r = this.again(db.lastInsertRowid);
            if (first.length)
            {
                finish(r, "refused", "another request");
                execute("UPDATE access SET crossed=? WHERE id=?", first, r.id);
                say(r);
                return false;
            }
            say(r, "access.asked", calledBy(r) ~ ", on another server, asks for access to your company: " ~ listed(r.theirs).join(", ") ~ ".");
            return true;
        });
    }

    /// Take a request, or the answer to one, that was given to a manager by hand as a piece of text. It is only read: who it comes from is still to be checked.
    Access open(string company, By by, string text)
    {
        import headcount.wire : fromBase64Url;

        managed(company, by);
        text = text.strip;
        string record;
        if (text.startsWith(TEXT))
            try record = cast(string) fromBase64Url(text[TEXT.length .. $]);
            catch (Exception) {}
        const rec = parsed(record);
        if (rec.role == "asks")
        {
            deliver(company, by, record);
            return view(rows("request=?2 AND company=?3", rec.request, company)[0]);
        }
        const r = mine(company, rec.request);
        fits(r, rec);
        if (!adopt(r, rec, true)) throw new AccessRefused("over", OVER);
        return view(this.again(r.id));
    }

    // ── who the other side is ──

    // Whether the other side's record is of the request held here, with the same company, terms and time, and with this side's own key and address in it.
    private void fits(const Row r, const Record rec)
    {
        const them = r.asks ? rec.grants : rec.asks, us = r.asks ? rec.asks : rec.grants;
        if (r.peer_server == server) throw new AccessRefused("same_server", "This server knows both companies: there is nothing to check.");
        if (rec.request != r.request || rec.role == r.role || rec.deadline != r.deadline || them.party.server != r.peer_server || them.party.company != r.peer_company
            || us.party.server != server || us.party.company != r.company || rec.asked != (r.asks ? r.ours : r.theirs) || rec.given != (r.asks ? r.theirs : r.ours))
            throw new AccessRefused("mismatch", MISMATCH);
        // The one that grants has had this side's key from the start. The one that asks may not have met the other yet.
        if (r.asks ? us.key != r.own_key || us.address != r.own_address : them.key != r.peer_key || them.address != r.address) throw new AccessRefused("mismatch", MISMATCH);
        if (!them.address.length && !r.own_address.length) throw new AccessRefused("no_address", NO_ADDRESS);
    }

    /*
     * Hold what the company that grants says of itself, for the one that asks. What a manager has checked stays: over
     * the line nothing takes its place but the hour of a setup by hand, which the key that was checked has signed. A
     * manager may put something else in its place, and has to check that anew.
     */
    private bool adopt(const Row r, const Record rec, bool byManager)
    {
        const them = rec.grants, known = r.peer_key == them.key && r.address == them.address;
        if (known && r.setup == rec.setup && r.setup_until == rec.until) return true;
        if (r.state != "asked") return false;
        if (rec.until.length && (rec.until <= clock().timestamp || rec.until > (clock() + BY_HAND_FOR + CLOCKS_DIFFER).timestamp)) return false;
        const begins = known && !r.setup.length;
        if (!begins && r.checked_by && !byManager) return false;
        execute("UPDATE access SET peer_key=?, address=?, setup=?, setup_until=?, peer_id=?, peer_title=?, name=?, checked_by=?, peer_checked=? WHERE id=?",
            them.key, them.address, rec.setup, rec.until, them.party.id, them.party.title, r.name.length ? r.name : nameFor(own(r.company), null, them.party.id, r.id),
            begins ? r.checked_by : 0, begins ? r.peer_checked : 0, r.id);
        greeted.remove(r.id);
        next.remove(r.id);
        say(r);
        return true;
    }

    /**
     * Check the other side by its own record of the request, for a manager who has read it there, signed in to that
     * server, and who approves the address it is reached at. It is no consent: a request stays as it is until somebody
     * grants it. It does complete a grant that waits for it, so `terms` names what the manager was shown, as in `grant`.
     */
    Access check(string company, By by, string request, string terms, string record, string address)
    {
        managed(company, by);
        auto r = mine(company, request);
        if (r.peer_server != server && !same(terms, termsOf(r))) throw new AccessRefused("changed", CHANGED);
        const rec = parsed(record);
        fits(r, rec);
        const them = r.asks ? rec.grants : rec.asks;
        if (address != them.address) throw new AccessRefused("bad_address", "The other server gives another address than the one you approved.");
        if (over(rec.state))
        {
            finishedThere(r, rec.state);
            return view(again(r.id));
        }
        if (r.asks)
        {
            if (!adopt(r, rec, true)) throw new AccessRefused("over", OVER);
            r = again(r.id);
        }
        vouch(r, by);
        if (r.asks) heard(again(r.id), rec.state, r.peer_checked != 0);
        return view(again(r.id));
    }

    /// Check the other side by the code that its manager was shown there, and has told.
    Access checkCode(string company, By by, string request, string terms, string code)
    {
        managed(company, by);
        const r = mine(company, request);
        if (r.peer_server == server) throw new AccessRefused("same_server", "This server knows both companies: there is nothing to check.");
        if (vouched(r)) return view(r);
        if (!same(terms, termsOf(r))) throw new AccessRefused("changed", CHANGED);
        if (r.asks ? !r.peer_key.length : !r.setup.length) throw new AccessRefused("over", "No setup by code is under way for that request.");
        if (!same(plainCode(code), plainCode(codeOf(agreement(r), r.asks ? "grants" : "asks")))) throw new AccessRefused("wrong_code", WRONG_CODE);
        vouch(r, by);
        return view(again(r.id));
    }

    // A manager says that the other side is who it is meant to be. With a grant already given, that completes it.
    private void vouch(const Row r, By by)
    {
        execute("UPDATE access SET checked_by=?, state=CASE WHEN state='pending' THEN 'granted' ELSE state END WHERE id=?", by.staff, r.id);
        next.remove(r.id);
        say(r);
    }

    // What the other side says of itself, signed with its key or read at its server.
    private void heard(const Row r, string state, bool checked)
    {
        static bool granted(string s) => s == "pending" || s == "granted" || s == "active";
        // Whoever has not been checked can say that it was granted once, and not again and again.
        if (r.asks && !r.checked_by && granted(r.peer_state) && state == "asked") return;
        if (r.peer_state == state && (r.peer_checked != 0) == checked) return;
        execute("UPDATE access SET peer_state=?, peer_checked=? WHERE id=?", state, checked ? 1 : 0, r.id);
        if (!r.asks || !granted(state) || granted(r.peer_state)) say(r);
        else if (state == "pending") say(r, "access.granted", calledBy(r) ~ " granted your company access. Each side still has to check the other, within the hour.");
        else say(r, "access.granted", calledBy(r) ~ " granted your company access.");
    }

    // ── granting, refusing and ending ──

    /**
     * Grant a request, for whoever manages the company it was made to. `terms` names what they were shown; if anything
     * of that has changed since, nothing is granted. On this server both have their access at once. Of a company on
     * another server it is an approval, which can be taken back until the two servers have met. Without a check of the
     * other side it only begins a setup by hand, which lasts an hour.
     */
    Access grant(string company, By by, string request, string terms, string name)
    {
        import std.uuid : randomUUID;

        const us = own(company);
        managed(company, by);
        const r = mine(company, request);
        if (r.asks) fail("Your company asked for this. The other one has to grant it.");
        // Given by somebody who has lost the company since, a grant is none, and can be given anew.
        const given = managedBy(company, r.granted_by);
        if (r.state == "active" || (r.state == "granted" && given)) return view(r);
        if (!same(terms, termsOf(r))) throw new AccessRefused("changed", CHANGED);
        if (r.state == "pending" && given) return view(r);
        const local = r.peer_server == server;
        transaction({
            const called = nameFor(us, name, local ? own(r.peer_company).id : r.peer_id, r.id), at = clock().timestamp;
            if (!local)
            {
                if (vouched(r)) execute("UPDATE access SET state='granted', name=?, granted_by=?, granted_name=? WHERE id=?", called, by.staff, by.handle, r.id);
                else execute("UPDATE access SET state='pending', name=?, granted_by=?, granted_name=?, setup=?, setup_until=? WHERE id=?", called, by.staff, by.handle,
                    r.setup.length ? r.setup : randomUUID().toString, r.setup.length ? r.setup_until : (clock() + BY_HAND_FOR).timestamp, r.id);
                say(r);
                return;
            }
            auto found = rows("request=?2 AND company=?3 AND role='asks' AND state='asked'", request, r.peer_company);
            if (!found.length) throw new AccessRefused("over", OVER);
            const there = found[0];
            if (!managedBy(there.company, there.asked_by)) throw new AccessRefused("not_manager", "Whoever asked no longer manages that company. Somebody who does has to ask again.");
            const theirName = there.name.length ? there.name : nameFor(own(there.company), null, us.id, there.id);
            execute("UPDATE access SET state='active', confirmed=1, active_at=?, name=? WHERE id=?", at, theirName, there.id);
            execute("UPDATE access SET state='active', confirmed=1, active_at=?, name=?, granted_by=?, granted_name=? WHERE id=?", at, called, by.staff, by.handle, r.id);
            settled(r);
            settled(there);
            say(r);
            say(there, "access.granted", calledBy(there) ~ " granted your company access.");
        });
        next.remove(r.id);
        return view(again(r.id));
    }

    /**
     * Refuse a request, withdraw one or end access, for whoever manages either company: which of these it is follows
     * from whose request it is and how far it has come. It is final. The other side is told when it can be; one that
     * cannot be told finds out when it next asks. A side that connects keeps trying to tell the other for a week.
     */
    Access end(string company, By by, string request)
    {
        managed(company, by);
        tidy(company);
        auto found = rows("request=?2 AND company=?3", request, company);
        if (!found.length) fail("No such request.");
        const r = found[0];
        if (over(r.state)) return view(r);
        const state = r.state == "active" ? "ended" : r.asks ? "withdrawn" : "refused";
        transaction({
            finish(r, state, by.handle);
            say(r);
            if (r.peer_server == server)
                foreach (o; rows("request=?2 AND company=?3 AND " ~ OPEN, request, r.peer_company)) finishedThere(o, state);
        });
        if (!again(r.id).told)
        {
            if (aside is null) pass(company, request);
            else apart(r.id, company, request);
        }
        return view(again(r.id));
    }

    // ── what another server asks ──

    private static PeerAnswer no() => PeerAnswer(403, PAIR_REFUSED);

    private PeerAnswer reply(const Row r, string kind, string context, const Json said)
    {
        const text = said.toString;
        return PeerAnswer(200, text, signed(r.secret, signing(kind, r.request, context, text)));
    }

    /**
     * Answer another server. `hello` shows each side that the other still holds its key. `prepare`, `ready` and `done`
     * begin access, and `exchange` carries commands both ways; each is signed over the words both gave in that `hello`.
     * Whatever is wrong with a request, it is refused in the same words.
     */
    PeerAnswer answer(string what, string body, string proof)
    {
        try
        {
            if (proof.length != SIGNATURE_LENGTH) return no;
            const asked = parseJsonString(body);
            const request = asked.str("request");
            if (!isRequest(request)) return no;
            auto found = rows("request=?2 AND peer_server<>?1", request);
            if (!found.length) return no;
            tidy(found[0].company);
            const r = again(found[0].id);
            if (!r.secret.length) return no;
            return what == "hello" ? greet(r, asked, body, proof) : what.among("prepare", "ready", "done", "exchange") ? continued(r, what, asked, body, proof) : no;
        }
        catch (Exception) return no;
    }

    /// Whether a server that greeted this one a moment ago is still to say what it has for access in use. Only then is more than a few lines read from it.
    bool expecting(string request)
    {
        if (!isRequest(request)) return false;
        foreach (r; rows("request=?2 AND peer_server<>?1 AND state='active'", request))
            if (auto g = r.id in greeted) return g.until > clock();
        return false;
    }

    // The side that is connected to, greeted by the side that connects. Each shows the other its key over a word the other just made up.
    private PeerAnswer greet(Row r, const Json asked, string body, string proof)
    {
        const word = asked.str("word"), state = asked.str("state"), text = signing("hello", r.request, "", body);
        if (!isKey(word) || !state.length) return no;
        if (r.asks && asked.str("record").length)
        {
            // The side that granted says who it is. Until a manager here has checked that, it is only a claim: what makes it good is the code.
            const rec = parsed(asked.str("record"));
            if (!genuine(rec.grants.key, text, proof)) return no;
            fits(r, rec);
            // That it is over may be known to whoever holds the request. It may have been granted again meanwhile, with a new key.
            if (over(r.state)) return reply(r, "welcome", word, Json(["state": Json(r.state)]));
            adopt(r, rec, false);
            r = again(r.id);
        }
        if (!r.peer_key.length || !genuine(r.peer_key, text, proof)) return no;
        if (!over(r.state) && over(state))
        {
            // Nobody here has checked who says so. It is noted for the manager, and ends nothing.
            if (r.asks && !r.checked_by) heard(r, state, false);
            else finishedThere(r, state);
            r = again(r.id);
        }
        if (over(r.state) || over(state)) return reply(r, "welcome", word, Json(["state": Json(r.state)]));
        heard(r, state, asked.yes("checked"));
        const agreed = agreement(r), mine = secret();
        greeted[r.id] = Greeted(word, mine, agreed, clock() + READY_FOR);
        auto said = Json(["word": Json(mine), "state": Json(r.state), "checked": Json(r.checked_by != 0), "agreement": Json(agreed)]);
        if (!r.asks && r.state != "active") said["record"] = recordOf(r);
        return reply(r, "welcome", word, said);
    }

    // What follows a greeting: signed over the words of both and the agreement, and good for this exchange alone.
    private PeerAnswer continued(const Row r, string what, const Json asked, string body, string proof)
    {
        auto g = r.id in greeted;
        if (g is null || over(r.state)) return no;
        const now = *g, context = both(now.theirs, now.mine, now.agreement);
        if (!now.agreement.length || now.until <= clock() || !genuine(r.peer_key, signing(what, r.request, context, body), proof)) return no;
        if (what == "prepare")
        {
            // It asked and connects. This side granted: if all stands, it says that it is ready, and waits a minute.
            if (r.asks || !stands(r, now.agreement)) return no;
            greeted[r.id] = Greeted(now.theirs, now.mine, now.agreement, clock() + READY_FOR, true);
            return reply(r, "ready", context, Json(["ready": Json(true)]));
        }
        // Each greeting is good for one commit or one exchange.
        greeted.remove(r.id);
        if (what == "done")
        {
            // It asked, has committed, and says so. This side commits last, if all still stands.
            if (r.asks || !now.ready || !commit(r.id, now.agreement)) return no;
            return reply(r, "settled", context, Json(["state": Json("active")]));
        }
        if (what == "ready")
        {
            // It granted, connects, and is ready. This side asked and commits first.
            if (!r.asks || !commit(r.id, now.agreement)) return no;
            return reply(r, "done", context, Json(["state": Json("active")]));
        }
        if (r.state != "active" || r.peer_state != "active") return no;
        confirm(r);
        const side = inUse(r);
        settle(side, asked);
        auto said = Json.emptyObject;
        took(side, asked["commands"], said);
        said["commands"] = asJson(waiting(side));
        return reply(r, "answer", context, said);
    }

    // ── beginning ──

    // Whether all that access rests on stands at this moment, for the agreement both have named: nothing withdrawn, nobody's leave gone, no time over.
    private bool stands(const Row r, string agreed)
    {
        const at = clock().timestamp;
        return (r.state == "active" || r.state == (r.asks ? "asked" : "granted")) && r.deadline > at && (!r.setup_until.length || r.setup_until > at)
            && vouched(r) && managedBy(r.company, r.asks ? r.asked_by : r.granted_by) && agreed.length && same(agreement(r), agreed);
    }

    // This side's own decision that access is in use, made in one transaction with everything it rests on.
    private bool commit(long id, string agreed)
    {
        return transaction({
            const r = again(id);
            if (!stands(r, agreed)) return false;
            if (r.state == "active") return true;
            execute("UPDATE access SET state='active', active_at=? WHERE id=?", clock().timestamp, id);
            settled(r);
            say(r);
            return true;
        });
    }

    // The other side has shown that it is in use there as well.
    private void confirm(const Row r)
    {
        if (r.confirmed) return;
        execute("UPDATE access SET confirmed=1 WHERE id=?", r.id);
        say(r);
    }

    // ── commands ──

    private PairUser user(string company, string operation)
    {
        auto found = (company ~ "\n" ~ operation) in users;
        if (found !is null) return *found;
        return find is null ? null : find(company, operation);
    }

    private Command[] waiting(const Pair side)
    {
        Command[] list;
        foreach (operation; side.operations)
        {
            auto u = user(side.company, operation);
            if (u is null) continue;
            foreach (c; u.waiting(side, BATCH))
                if (c.operation == operation && list.length < BATCH) list ~= c;
        }
        return list;
    }

    // Take the commands the other side sent. Each is allowed only what was granted, however often it comes.
    private void took(const Pair side, const Json commands, ref Json said)
    {
        Json[] applied, turned;
        if (commands.type == Json.Type.array)
            foreach (i; 0 .. commands.length)
            {
                const c = commands[i];
                const id = c.str("id"), operation = c.str("operation");
                if (!id.length) continue;
                auto u = side.allowed.canFind(operation) ? user(side.company, operation) : null;
                if (u is null)
                {
                    turned ~= Json(["id": Json(id), "why": Json("Your company has no access for that.")]);
                    continue;
                }
                try
                {
                    u.take(side, Command(id, operation, cast() c["payload"]));
                    applied ~= Json(id);
                }
                catch (HeadcountError e) turned ~= Json(["id": Json(id), "why": Json(e.msg)]);
                catch (Exception)
                {
                    // Neither taken nor refused: it comes again.
                }
            }
        said["taken"] = Json(applied);
        said["refused"] = Json(turned);
    }

    // What the other side says became of the commands it was sent.
    private void settle(const Pair side, const Json said)
    {
        PairUser[] mine;
        foreach (operation; side.operations)
            if (auto u = user(side.company, operation)) mine ~= u;
        if (said.type != Json.Type.object) return;
        const applied = said["taken"], turned = said["refused"];
        if (applied.type == Json.Type.array)
            foreach (i; 0 .. applied.length)
                if (applied[i].type == Json.Type.string)
                    foreach (u; mine) u.taken(side, applied[i].get!string);
        if (turned.type == Json.Type.array)
            foreach (i; 0 .. turned.length)
                if (turned[i].str("id").length)
                    foreach (u; mine) u.refused(side, turned[i].str("id"), turned[i].str("why"));
    }

    /**
     * Carry what waits for the companies that one has access to, and bring along requests that wait for the other
     * server. Call it often: it does little when there is nothing to do. Between companies of this server it is done
     * at once. For another server this side connects, apart from the caller, no more often than it should.
     */
    void turn(string company)
    {
        tidy(company);
        foreach (r; rows("company=?2 AND (" ~ OPEN ~ " OR told=0)", company))
        {
            if (r.peer_server == server)
            {
                if (r.state == "active") carry(company, r.request);
                continue;
            }
            if (!calls(r) || wire is null || (r.id in busy)) continue;
            if (auto n = r.id in next)
                if (n.at > clock() && (n.failed || r.state != "active" || !r.confirmed || (!(r.id in owed) && !waiting(inUse(r)).length))) continue;
            if (aside is null) carry(company, r.request);
            else apart(r.id, company, r.request);
        }
    }

    private void carry(string company, string request)
    {
        foreach (round; 0 .. 8)
            if (!pass(company, request)) break;
    }

    private void apart(long id, string company, string request)
    {
        if (id in busy) return;
        busy[id] = true;
        try
            aside({
                scope (exit) busy.remove(id);
                carry(company, request);
            });
        catch (Exception) busy.remove(id);
    }

    /**
     * Carry what waits for one other company, once. Between companies of this server it is handed across. To another
     * server this side connects and greets it, and then does what the two are ready for: begin, or send. Says whether
     * there may be more to do at once.
     */
    bool pass(string company, string request)
    {
        auto found = rows("request=?2 AND company=?3", request, company);
        if (!found.length) return false;
        auto r = found[0];
        if (r.peer_server == server)
        {
            auto theirs = rows("request=?2 AND company=?3 AND peer_server=?1 AND peer_company=?4 AND state='active'", request, r.peer_company, company);
            if (r.state != "active" || !theirs.length) return false;
            auto sent = waiting(inUse(r));
            auto answer = Json.emptyObject;
            took(inUse(theirs[0]), asJson(sent), answer);
            settle(inUse(r), answer);
            return sent.length == BATCH;
        }
        if (!calls(r) || wire is null) return false;
        // Until this has gone through it counts as not having, so that one that stops half-way is not hurried. Nothing is called wrong before it is.
        auto last = r.id in next;
        next[r.id] = Next(clock() + AFTER_FAILURE, true, last is null ? null : last.trouble);

        // Greet: nothing of the company's goes to a server that has not just shown it holds the key.
        const word = secret(), began = clock(), telling = over(r.state);
        auto hello = Json(["request": Json(request), "word": Json(word), "state": Json(r.state), "checked": Json(r.checked_by != 0)]);
        if (!r.asks && !telling && r.state != "active") hello["record"] = recordOf(r);
        Json said;
        if (!asked(r, "hello", hello, "", "welcome", word, said)) return false;
        const theirState = said.str("state"), theirWord = said.str("word");
        r = again(r.id);
        if (over(r.state))
        {
            // Over here while the other was being greeted, it still has to be told; over before, it has been.
            if (telling || over(theirState)) execute("UPDATE access SET told=1, secret='' WHERE id=?", r.id);
            next.remove(r.id);
            return !telling && !over(theirState);
        }
        if (over(theirState))
        {
            finishedThere(r, theirState);
            return false;
        }
        if (!isKey(theirWord)) return false;
        try
            if (r.asks && said.str("record").length)
            {
                const rec = parsed(said.str("record"));
                fits(r, rec);
                adopt(r, rec, false);
                r = again(r.id);
            }
        catch (HeadcountError) return false;
        heard(r, theirState, said.yes("checked"));
        r = again(r.id);
        // It may have been set to none by what was just taken in: this is not a failure.
        next[r.id] = Next(clock() + WAITING);
        const agreed = agreement(r), context = both(word, theirWord, agreed);
        if (!agreed.length || !same(agreed, said.str("agreement")))
        {
            if (r.checked_by) next[r.id] = Next(clock() + WAITING, false, "The two servers do not hold the same request. Check the other side again, or end this one and ask anew.");
            return false;
        }
        if (r.state == "active" && theirState == "active")
        {
            confirm(r);
            return exchanged(r, context);
        }
        auto plain = Json(["request": Json(request)]);
        if (r.asks && theirState == "granted" && stands(r, agreed))
        {
            // The other side says that it is ready, this one commits and says so, and the other commits last.
            next[r.id] = Next(clock() + AFTER_FAILURE, true);
            if (!asked(r, "prepare", plain, context, "ready", context, said) || clock() > began + READY_FOR || !commit(r.id, agreed)) return false;
            next[r.id] = Next(clock() + AFTER_FAILURE, true);
            if (!asked(r, "done", plain, context, "settled", context, said)) return false;
        }
        else if (!r.asks && said.yes("checked") && stands(r, agreed))
        {
            // This side is ready and says so, the other commits, and this one commits last.
            next[r.id] = Next(clock() + AFTER_FAILURE, true);
            const ready = clock();
            if (!asked(r, "ready", plain, context, "done", context, said) || clock() > ready + READY_FOR || !commit(r.id, agreed)) return false;
        }
        else return false;
        r = again(r.id);
        if (r.state != "active") return false;
        confirm(r);
        next.remove(r.id);
        return true;
    }

    // The side that connects, once both have said that access is in use: it sends what it has and takes what the other has for it.
    private bool exchanged(const Row r, string context)
    {
        auto side = inUse(r);
        auto sent = waiting(side);
        auto debts = r.id in owed;
        Json[] applied, turned;
        if (debts !is null)
        {
            foreach (id; debts.taken) applied ~= Json(id);
            foreach (d; debts.refused) turned ~= Json(["id": Json(d[0]), "why": Json(d[1])]);
        }
        next[r.id] = Next(clock() + AFTER_FAILURE, true);
        Json said;
        if (!asked(r, "exchange", Json(["request": Json(r.request), "commands": asJson(sent), "taken": Json(applied), "refused": Json(turned)]), context, "answer", context, said)) return false;
        owed.remove(r.id);
        next[r.id] = Next(clock() + POLL);
        settle(side, said);
        if (again(r.id).state != "active") return false;
        // What the other side neither took nor refused goes again, but not before the next time it would be asked anyway.
        auto left = waiting(side);
        const stuck = sent.any!(c => left.any!(w => w.id == c.id));
        if (stuck) next[r.id] = Next(clock() + POLL, true);
        auto arrived = Json.emptyObject;
        took(side, said["commands"], arrived);
        Owed debt;
        foreach (id; arrived["taken"]) debt.taken ~= id.get!string;
        foreach (d; arrived["refused"]) debt.refused ~= [d.str("id"), d.str("why")];
        const more = debt.taken.length || debt.refused.length;
        if (more) owed[r.id] = debt;
        return !stuck && (more || sent.length == BATCH);
    }

    // Ask the other server one thing, signed, and take only an answer signed in turn.
    private bool asked(const Row r, string what, const Json body, string context, string answerKind, string answerContext, out Json said)
    {
        const text = body.toString;
        Answer answer;
        try answer = wire.send(Ask(method: "POST", url: r.address ~ "/api/peer/" ~ what, headers: ["Content-Type": "application/json", PAIR: r.request,
            PROOF: signed(r.secret, signing(what, r.request, context, text))], body: text, publicOnly: true));
        catch (NotPublic)
        {
            next[r.id] = Next(clock() + AFTER_FAILURE, true, "The other server's address leads to a private network, so nothing is sent there. It has to be a public one.");
            return false;
        }
        catch (Exception)
        {
            next[r.id] = Next(clock() + AFTER_FAILURE, true, "The other server does not answer.");
            return false;
        }
        if (answer.status == 200 && genuine(r.peer_key, signing(answerKind, r.request, answerContext, answer.body), answer.header(PROOF.toLower)))
        {
            try said = parseJsonString(answer.body);
            catch (Exception) return false;
            return said.type == Json.Type.object;
        }
        next[r.id] = Next(clock() + AFTER_FAILURE, true,
            "The server at that address does not answer for this request. If it was moved or copied, end this access and ask again.");
        return false;
    }
}

version (unittest)
{
    // A line between test servers: each is reached at its address, unless the line is down or an answer is lost.
    package(headcount) final class Line : Wire
    {
        Pairs[string] at;
        Ask[] asked;
        bool down;
        string lose; // the answer to the next request of this kind is lost on its way back
        Answer delegate(Ask) instead; // answers in place of whoever is at the address
        void delegate(string what) before, after; // something happens just before a request of some kind arrives, or just after it was answered

        Answer send(Ask ask)
        {
            import std.string : indexOf;

            import headcount.forge : ForgeError;

            assert(ask.publicOnly);
            const cut = ask.url.indexOf("/api/peer/");
            const what = ask.url[cut + "/api/peer/".length .. $];
            if (before !is null) before(what);
            asked ~= ask;
            if (down) throw new ForgeError("nothing is listening");
            if (instead !is null) return instead(ask);
            auto there = ask.url[0 .. cut] in at;
            if (there is null) throw new ForgeError("nothing is listening");
            const said = (*there).answer(what, ask.body, ask.headers.get(PROOF, null));
            if (after !is null) after(what);
            if (lose == what)
            {
                lose = null;
                throw new ForgeError("the answer was lost");
            }
            string[string] headers;
            if (said.proof.length) headers[PROOF.toLower] = said.proof;
            return Answer(said.status, headers, said.text);
        }

        void stream(Ask ask, scope bool delegate(const Answer head) wanted, scope void delegate(const(ubyte)[]) part)
        {
            assert(0);
        }
    }

    // What a company's managers are shown of a request at this moment.
    private string shown(Pairs at, string company, string request)
    {
        import std.algorithm : find;

        return at.list(company).find!(a => a.request == request)[0].terms;
    }

    private Access enter(Pairs at, string company, By by, string request, string code) => at.checkCode(company, by, request, shown(at, company, request), code);

    /// Have one company ask another for access and the other grant it, by a manager who is signed in to both servers. Gives the request.
    package(headcount) string give(Pairs asking, string asker, Pairs granting, string granter, By by, string name = null, string nameThere = null)
    {
        bool again;
        const request = asking.ask(asker, by, Party(granting.serverId, granter), OPERATIONS, OPERATIONS, name, again).request;
        if (asking.serverId != granting.serverId)
        {
            assert(granting.deliver(granter, by, asking.carried(asker, request).record));
            const there = granting.carried(granter, request), here = asking.carried(asker, request);
            asking.check(asker, by, request, shown(asking, asker, request), there.record, there.selfAddress);
            granting.check(granter, by, request, shown(granting, granter, request), here.record, here.selfAddress);
        }
        granting.grant(granter, by, request, shown(granting, granter, request), nameThere);
        return request;
    }

    // What a company has for the others, by the names it calls them, and what it got from them.
    private final class Box : PairUser
    {
        Command[][string] outbox;
        string[] got, done, turned;
        string refuse;
        bool broken;

        void send(string name, string id, string text)
        {
            outbox[name] ~= Command(id, "chat", Json(["text": Json(text)]));
        }

        size_t left(string name) => outbox.get(name, null).length;

        Command[] waiting(const Pair pair, size_t most)
        {
            auto every = outbox.get(pair.name, null);
            return every.length > most ? every[0 .. most] : every;
        }

        private bool drop(string name, string id)
        {
            auto every = outbox.get(name, null);
            if (!every.any!(c => c.id == id)) return false;
            outbox[name] = every.filter!(c => c.id != id).array;
            return true;
        }

        void taken(const Pair pair, string id)
        {
            if (drop(pair.name, id)) done ~= id;
        }

        void refused(const Pair pair, string id, string why)
        {
            if (drop(pair.name, id)) turned ~= id ~ ": " ~ why;
        }

        void take(const Pair pair, const Command command)
        {
            if (broken) throw new Exception("not now");
            if (refuse.length) fail(refuse);
            const line = pair.name ~ " " ~ command.id ~ " " ~ command.payload["text"].get!string;
            if (!got.canFind(line)) got ~= line;
        }
    }

    private enum ADA = By(1, "ada"), BOB = By(2, "bob"), CAROL = By(3, "carol");

    // Some servers with their companies, one clock and one line between them. Ada, Bob and Carol manage every company until they are `gone`.
    private final class World
    {
        import std.datetime.date : DateTime;

        SysTime now;
        Line line;
        Party[string] companies;
        bool[string] gone;
        string[] notices;
        bool[string] asked; // whether the managers of a company, by its ID, have still to answer the request it was last told of
        private string base;
        private string[] files;
        private Pairs[] opened;

        this(string tag)
        {
            import std.conv : to;
            import std.file : tempDir;
            import std.path : buildPath;
            import std.process : thisProcessID;

            base = buildPath(tempDir, "headcount-pairs-" ~ tag ~ "-" ~ thisProcessID.to!string);
            now = SysTime(DateTime(2027, 1, 2, 10, 0, 0), UTC());
            line = new Line;
        }

        Party company(string server, string uid, string id, string title) => companies[server ~ "/" ~ uid] = Party(server, uid, id, title);

        string fileOf(string server) => base ~ "-" ~ server ~ ".db";

        Pairs open(string server, string address, string file = null)
        {
            import std.file : exists, remove;

            if (file is null) file = fileOf(server);
            if (!files.canFind(file))
            {
                files ~= file;
                if (file.exists && file == fileOf(server)) remove(file);
            }
            auto made = new Pairs(file, server);
            opened ~= made;
            made.clock = () => now;
            made.wire = line;
            made.address = address;
            made.party = (string uid) {
                auto found = (server ~ "/" ~ uid) in companies;
                return found is null ? Party.init : *found;
            };
            made.manages = (string uid, long staff) {
                import std.conv : to;

                return (uid ~ "/" ~ staff.to!string) !in gone;
            };
            made.told = (string uid, string request, string type, string line, bool asked) {
                if (type.length) notices ~= uid ~ " " ~ type ~ ": " ~ line;
                this.asked[uid] = asked;
            };
            if (publicAddress(address).length) line.at[address] = made;
            return made;
        }

        void close()
        {
            import std.file : exists, remove;

            foreach (one; opened) one.close();
            foreach (f; files)
                if (f.exists) remove(f);
        }
    }

    // A company on each of two servers, where the one asks the other. Exactly one of the two servers can be reached, unless it is said otherwise.
    private final class Duo
    {
        World w;
        Pairs a, b;
        Box boxA, boxB;
        string request;
        private string addressA, addressB;

        this(string tag, string addressA, string addressB)
        {
            w = new World(tag);
            this.addressA = addressA;
            this.addressB = addressB;
            w.company("A", "uid-a", "alpha", "Alpha");
            w.company("B", "uid-b", "beta", "Beta");
            boxA = new Box;
            boxB = new Box;
            restart();
            // There is always something waiting to go, each way.
            boxA.send("beta", "a1", "PRIVATE of Alpha");
            boxB.send("alpha", "b1", "PRIVATE of Beta");
        }

        void restart()
        {
            if (a !is null) a.close();
            if (b !is null) b.close();
            a = w.open("A", addressA);
            b = w.open("B", addressB);
            a.use("uid-a", "chat", boxA);
            b.use("uid-b", "chat", boxB);
        }

        void restartB()
        {
            b.close();
            b = w.open("B", addressB);
            b.use("uid-b", "chat", boxB);
        }

        // As `run`, with only one of the two there.
        void run1(Pairs one, string uid)
        {
            w.now += 16.seconds;
            one.turn(uid);
        }

        Access ofA() => a.list("uid-a")[$ - 1];
        Access ofB() => b.list("uid-b")[$ - 1];
        string states() => ofA.state ~ " " ~ ofB.state;

        void ask()
        {
            bool again;
            request = a.ask("uid-a", ADA, Party("B", "uid-b"), OPERATIONS, OPERATIONS, "beta", again).request;
            assert(!again);
        }

        void deliver()
        {
            assert(b.deliver("uid-b", CAROL, a.carried("uid-a", request).record));
        }

        void checkAtA()
        {
            const there = b.carried("uid-b", request);
            a.check("uid-a", ADA, request, shown(a, "uid-a", request), there.record, there.selfAddress);
        }

        void checkAtB(By by = BOB)
        {
            const there = a.carried("uid-a", request);
            b.check("uid-b", by, request, shown(b, "uid-b", request), there.record, there.selfAddress);
        }

        Access grant() => b.grant("uid-b", BOB, request, ofB.terms, null);

        // All that people do, one of whom is signed in to both servers.
        void arrange()
        {
            ask();
            deliver();
            checkAtA();
            checkAtB();
            grant();
        }

        // Time goes by, and both servers do what there is to do.
        void run()
        {
            w.now += 16.seconds;
            a.turn("uid-a");
            b.turn("uid-b");
        }

        // Nothing of either company has reached the other, or has even been on the line.
        bool silent() => !boxA.got.length && !boxB.got.length && !w.line.asked.any!(x => x.body.canFind("PRIVATE"));
        bool through() => boxA.got == ["beta b1 PRIVATE of Beta"] && boxB.got == ["alpha a1 PRIVATE of Alpha"];

        void close()
        {
            w.close();
        }
    }

    private string refusal(lazy void act)
    {
        try act();
        catch (AccessRefused e) return e.code;
        return "none";
    }

    private enum HERE = "https://here.example", THERE = "https://there.example";
}

// Two companies of one server.
unittest
{
    import std.exception : collectExceptionMsg;

    auto w = new World("one");
    scope (exit) w.close();
    auto s = w.open("S", "http://127.0.0.1:4780");
    const a = w.company("S", "uid-a", "alpha", "Alpha"), b = w.company("S", "uid-b", "beta", "Beta"), c = w.company("S", "uid-c", "gamma", "Gamma");
    auto boxA = new Box, boxB = new Box, boxC = new Box;
    s.use(a.company, "chat", boxA);
    s.use(b.company, "chat", boxB);
    s.use(c.company, "chat", boxC);
    bool again;
    Access ask(string from, By by, string to, string name = null) => s.ask(from, by, Party(null, to), OPERATIONS, OPERATIONS, name, again);
    Access grant(string company, By by, string request, string name = null)
    {
        foreach (one; s.list(company))
            if (one.request == request) return s.grant(company, by, request, one.terms, name);
        return s.grant(company, by, request, null, name);
    }

    // Nothing passes between companies of one server until the one has asked and the other has granted it.
    boxA.send("beta", "a1", "hello");
    s.turn(a.company);
    assert(!boxB.got.length && !s.list(a.company).length);
    assert(collectExceptionMsg(ask(a.company, ADA, "uid-x")) == "This server has no such company.");
    assert(collectExceptionMsg(ask("uid-x", ADA, b.company)) == "This server has no such company.");
    assert(collectExceptionMsg(ask(a.company, ADA, a.company)) == "A company needs no access to itself.");
    assert(collectExceptionMsg(s.ask(a.company, ADA, Party(null, b.company), ["chat", "move"], OPERATIONS, null, again)) == "Access can be given for: chat.");
    assert(collectExceptionMsg(s.ask(a.company, ADA, Party(null, b.company), OPERATIONS, null, null, again)) == "A chat goes both ways: ask for it in both directions.");
    w.gone["uid-a/2"] = true;
    assert(refusal(ask(a.company, BOB, b.company)) == "not_manager" && !s.list(a.company).length);
    const asked = ask(a.company, ADA, b.company);
    assert(!again && asked.state == "asked" && asked.direction == "asked" && asked.local && asked.checked && asked.name == "beta" && asked.asked_by == "ada"
        && asked.peer == b && !asked.address.length && asked.missing == ["grant"] && !asked.code.length && asked.deadline == (w.now + 14.days).timestamp);
    // It lies before the other company at once, and its managers hear of it. Who asked there is not for them to know.
    const lies = s.list(b.company)[0];
    assert(s.list(b.company).length == 1 && lies.request == asked.request && lies.direction == "received" && lies.state == "asked" && lies.peer == a && lies.missing == ["grant"]
        && !lies.asked_by.length && !lies.name.length && w.notices == ["uid-b access.asked: Alpha asks for access to your company: chat."]
        && w.asked == ["uid-a": false, "uid-b": true]);
    s.turn(a.company);
    s.turn(b.company);
    assert(!boxB.got.length && boxA.left("beta") == 1);
    // Asked again, by either of them, it is the same request.
    assert(ask(a.company, CAROL, b.company).request == asked.request && again && ask(b.company, BOB, a.company).request == asked.request && again && s.rows("id>0").length == 2);
    // There is nothing to carry or to check between companies the server knows.
    assert(refusal(s.carried(a.company, asked.request)) == "same_server" && refusal(s.checkCode(a.company, ADA, asked.request, asked.terms, "AAAA")) == "same_server");

    // Who asked cannot grant it, nor can a third company, somebody who does not manage the one asked, or anybody who was shown something else.
    assert(collectExceptionMsg(grant(a.company, ADA, asked.request)) == "Your company asked for this. The other one has to grant it.");
    assert(collectExceptionMsg(grant(c.company, CAROL, asked.request)) == "No such request.");
    w.gone["uid-b/3"] = true;
    assert(refusal(grant(b.company, CAROL, asked.request)) == "not_manager" && refusal(s.grant(b.company, BOB, asked.request, asked.terms[1 .. $], null)) == "changed");
    assert(collectExceptionMsg(grant(b.company, BOB, asked.request, "beta")) == "Choose a name that is not your own company's ID.");
    // Whoever asked must still manage that company when it is granted.
    w.gone["uid-a/1"] = true;
    assert(refusal(grant(b.company, BOB, asked.request)) == "not_manager" && s.list(a.company)[0].state == "asked" && s.list(b.company)[0].state == "asked" && s.list(a.company)[0].trouble.length);
    w.gone.remove("uid-a/1");
    const given = grant(b.company, BOB, asked.request);
    assert(given.state == "active" && given.name == "alpha" && given.granted_by == "bob" && !given.missing.length && s.list(a.company)[0].state == "active"
        && !s.list(a.company)[0].granted_by.length && w.notices[$ - 1] == "uid-a access.granted: Beta granted your company access." && !w.asked["uid-b"]);
    assert(grant(b.company, BOB, asked.request).state == "active" && w.notices.length == 2);

    // Now what waited goes, each way, once.
    s.turn(a.company);
    assert(boxB.got == ["alpha a1 hello"] && boxA.done == ["a1"] && !boxA.left("beta"));
    boxB.send("alpha", "b1", "hello back");
    s.turn(b.company);
    s.turn(b.company);
    assert(boxA.got == ["beta b1 hello back"] && boxB.done == ["b1"]);
    assert(s.named(a.company, "Beta").get.pair == asked.request && s.named(a.company, "gamma").isNull && s.named(c.company, "alpha").isNull && s.between(a.company, "S", b.company).get.name == "beta");
    // A third company of the server has no part in it.
    boxC.send("alpha", "c1", "let me in");
    s.turn(c.company);
    assert(boxA.got.length == 1 && collectExceptionMsg(s.end(c.company, CAROL, asked.request)) == "No such request.");

    // What the other side will not take is said so, once; what it could not take just now comes again.
    boxB.refuse = "No such person.";
    boxA.send("beta", "a2", "anyone?");
    s.turn(a.company);
    assert(boxA.turned == ["a2: No such person."] && !boxA.left("beta"));
    boxB.refuse = null;
    boxB.broken = true;
    boxA.send("beta", "a3", "again");
    s.turn(a.company);
    assert(boxA.left("beta") == 1 && !boxA.done.canFind("a3"));
    boxB.broken = false;
    s.turn(a.company);
    assert(boxB.got[$ - 1] == "alpha a3 again" && boxA.done[$ - 1] == "a3");
    // A command is allowed only for what was granted.
    auto verdict = Json.emptyObject;
    s.took(s.between(b.company, "S", a.company).get, parseJsonString(`[{"id":"m1","operation":"move","payload":{"text":"x"}}]`), verdict);
    assert(verdict["taken"].length == 0 && verdict["refused"][0]["why"] == "Your company has no access for that.");

    // Either may end it. Nothing passes from then on, either way; what waited stays where it was.
    assert(s.end(b.company, BOB, asked.request).state == "ended" && s.list(a.company)[0].state == "ended" && s.list(a.company)[0].ended_by == "the other company");
    assert(w.notices[$ - 1] == "uid-a access.ended: Beta ended the access between it and your company.");
    boxA.send("beta", "a5", "still there?");
    s.turn(a.company);
    s.turn(b.company);
    assert(boxA.left("beta") == 1 && refusal(grant(b.company, BOB, asked.request)) == "over" && s.end(b.company, BOB, asked.request).state == "ended");

    // Refused, withdrawn or left to lapse, a request gives nothing, and stays so. What is asked anew is another request.
    const second = ask(a.company, ADA, b.company);
    assert(!again && second.request != asked.request && s.end(b.company, BOB, second.request).state == "refused" && s.list(a.company)[1].state == "refused"
        && w.notices[$ - 1] == "uid-a access.refused: Beta refused your company's request for access.");
    const third = ask(a.company, ADA, b.company);
    assert(w.asked["uid-b"] && s.end(a.company, ADA, third.request).state == "withdrawn" && !w.asked["uid-b"] && s.list(b.company)[2].state == "withdrawn" && refusal(grant(b.company, BOB, third.request)) == "over");
    const fourth = ask(a.company, ADA, b.company);
    w.now += 15.days;
    assert(refusal(grant(b.company, BOB, fourth.request)) == "over" && s.list(a.company)[3].state == "lapsed" && s.list(b.company)[3].state == "lapsed");
    s.turn(a.company);
    assert(boxA.left("beta") == 1 && !boxB.got.canFind("alpha a5 still there?"));
    const fifth = give(s, b.company, s, a.company, ADA);
    s.turn(a.company);
    assert(boxB.got[$ - 1] == "alpha a5 still there?" && s.list(a.company)[$ - 1].request == fifth);

    // Names are a company's own: one that is taken is not given twice.
    assert(collectExceptionMsg(ask(a.company, ADA, c.company, "beta")) == "You already call another company beta. Choose another name.");
    w.company("S", "uid-d", "beta", "Another Beta");
    assert(ask(a.company, ADA, "uid-d").name == "beta-2");

    // Started again, the server has all that it had.
    s.close();
    s = w.open("S", null);
    assert(s.list(a.company)[$ - 2].state == "active" && s.list(a.company).length == 6);
}

// Two servers, of which one person is signed in to both: what has to be there before anything passes, whoever asks and whoever connects.
unittest
{
    foreach (i, addresses; [[null, THERE], [HERE, null], [HERE, THERE]])
    {
        import std.conv : to;

        auto d = new Duo("two" ~ i.to!string, addresses[0], addresses[1]);
        scope (exit) d.close();
        d.ask();
        d.run();
        assert(d.ofA.missing == ["grant", "check", "their_check"] && !d.ofA.checked && !d.ofA.code.length && !d.w.line.asked.length);
        // Carried to the other server it is shown to its managers, as a claim. Carried again it is the same one, with the same deadline.
        const carried = d.a.carried("uid-a", d.request);
        assert(carried.record.length < 2048 && carried.self.company == "uid-a" && carried.other.server == "B" && carried.selfAddress == (addresses[0] is null ? "" : HERE)
            && !carried.record.canFind(d.a.rows("request=?2", d.request)[0].secret));
        d.deliver();
        const until = d.ofB.deadline;
        d.w.now += 1.hours;
        d.deliver();
        assert(d.b.list("uid-b").length == 1 && d.ofB.deadline == until && until == d.ofA.deadline && d.ofB.peer == Party("A", "uid-a", "alpha", "Alpha") && !d.ofB.checked
            && d.ofB.address == carried.selfAddress && d.w.notices == ["uid-b access.asked: Alpha (not yet checked), on another server, asks for access to your company: chat."]);
        d.run();
        // Receiving a request connects to nobody.
        assert(!d.w.line.asked.length && d.states == "asked asked");
        // Each side checks the other. That is no consent: nothing is granted by it.
        d.checkAtA();
        d.checkAtB();
        d.run();
        assert(d.ofA.checked && d.ofB.checked && d.ofB.missing[0] == "grant" && d.states == "asked asked" && d.silent && d.a.named("uid-a", "beta").isNull && d.w.asked["uid-b"]);
        d.grant();
        assert(!d.w.asked["uid-b"] && d.ofB.state == "granted" && d.ofB.name == "alpha" && d.silent);
        d.run();
        d.run();
        assert(d.states == "active active" && d.through && !d.ofA.missing.length && !d.ofB.missing.length, d.states);
        assert(d.w.notices.length == 2 && d.w.notices[1] == "uid-a access.granted: Beta granted your company access.");
        // The side without a public address is the one that connects. When both have one, the side that granted does.
        foreach (x; d.w.line.asked) assert(x.url.startsWith(addresses[0] is null ? THERE : HERE));
        // Started again, and with its own messages since, it is as it was.
        d.restart();
        d.boxA.send("beta", "a2", "PRIVATE two");
        d.run();
        assert(d.boxB.got.length == 2 && d.boxA.done == ["a1", "a2"]);
        // Ended by the side that asked, or by the other. Nothing more passes, and the other side learns of it.
        d.boxA.send("beta", "a3", "PRIVATE three");
        d.boxB.send("alpha", "b3", "PRIVATE three");
        if (i % 2) d.a.end("uid-a", ADA, d.request);
        else d.b.end("uid-b", BOB, d.request);
        d.run();
        assert(d.states == "ended ended" && d.boxA.got.length == 1 && d.boxB.got.length == 2);
        const before = d.w.line.asked.length;
        d.run();
        assert(d.w.line.asked.length == before);
    }
}

// Withdrawn, refused, lapsed, or given by somebody who no longer may: at whatever moment of the exchange that happens, nothing of either company passes.
unittest
{
    import std.conv : to;

    static struct Case
    {
        string at; // the message of the exchange that it happens just before, or just after the answer to
        bool after;
        void function(Duo) what;
        string then; // how it stands on both sides
    }

    // The side that asked connects and says `prepare` and `done`; or the side that granted does, and says `ready`.
    auto cases = [
        Case("prepare", false, (Duo d) { d.b.end("uid-b", BOB, d.request); }, "refused refused"),
        Case("prepare", true, (Duo d) { d.b.end("uid-b", BOB, d.request); }, "refused refused"),
        Case("prepare", true, (Duo d) { d.a.end("uid-a", ADA, d.request); }, "withdrawn withdrawn"),
        Case("done", false, (Duo d) { d.b.end("uid-b", BOB, d.request); }, "refused refused"),
        Case("done", false, (Duo d) { d.a.end("uid-a", ADA, d.request); }, "ended ended"),
        Case("done", false, (Duo d) { d.w.now += 15.days; }, "lapsed lapsed"),
        Case("ready", false, (Duo d) { d.a.end("uid-a", ADA, d.request); }, "withdrawn withdrawn"),
        Case("ready", true, (Duo d) { d.b.end("uid-b", BOB, d.request); }, "refused refused"),
        Case("ready", true, (Duo d) { d.a.end("uid-a", ADA, d.request); }, "ended ended"),
        Case("ready", true, (Duo d) { d.w.now += 15.days; }, "lapsed lapsed"),
        // These can be put right: then the two servers begin again, with new words.
        Case("prepare", false, (Duo d) { d.w.gone["uid-b/2"] = true; }, "asked granted"),
        Case("prepare", true, (Duo d) { d.w.gone["uid-a/1"] = true; }, "asked granted"),
        Case("prepare", true, (Duo d) { d.w.now += 2.minutes; }, "asked granted"),
        Case("done", false, (Duo d) { d.w.gone["uid-b/2"] = true; }, "active granted"),
        Case("done", false, (Duo d) { d.w.gone["uid-b/3"] = true; }, "active granted"),
        Case("done", false, (Duo d) { d.w.now += 2.minutes; }, "active granted"),
        Case("done", false, (Duo d) { d.restartB(); }, "active granted"),
        Case("ready", false, (Duo d) { d.w.gone["uid-a/1"] = true; }, "asked granted"),
        Case("ready", true, (Duo d) { d.w.gone["uid-b/2"] = true; }, "active granted"),
        Case("ready", true, (Duo d) { d.w.gone["uid-b/3"] = true; }, "active granted"),
        Case("ready", true, (Duo d) { d.w.now += 2.minutes; }, "active granted")];
    foreach (n, one; cases)
    {
        auto d = new Duo("moment", one.at == "ready" ? HERE : null, one.at == "ready" ? null : THERE);
        scope (exit) d.close();
        d.ask();
        d.deliver();
        d.checkAtA();
        // One manager checks, and another grants.
        d.checkAtB(CAROL);
        d.grant();
        bool happened;
        void act(string what)
        {
            if (what != one.at || happened) return;
            happened = true;
            one.what(d);
        }

        if (one.after) d.w.line.after = &act;
        else d.w.line.before = &act;
        d.run();
        string now() => "case " ~ n.to!string ~ ": " ~ d.states;
        assert(happened && d.silent, now);
        if (one.then.canFind("granted"))
        {
            assert(d.states == one.then, now);
            d.w.gone = null;
            d.run();
            d.run();
            assert(d.states == "active active" && d.through, now);
            continue;
        }
        d.run();
        d.run();
        assert(d.states == one.then && d.silent, now);
        // Over is over: also when both start again, and with whatever was said before.
        d.restart();
        foreach (x; d.w.line.asked.dup)
        {
            const said = d.w.line.send(x);
            assert(said.status == 403 || parseJsonString(said.body)["state"].get!string.over, now);
        }
        d.run();
        assert(d.states == one.then && d.silent && refusal(d.checkAtA()) == "over" && refusal(d.grant()) == "over", now);
    }
}

// What one server says is kept by somebody, and arrives late. It is good for nothing by then.
unittest
{
    foreach (kept; ["prepare", "done", "ready"])
    {
        auto d = new Duo("late", kept == "ready" ? HERE : null, kept == "ready" ? null : THERE);
        scope (exit) d.close();
        d.arrange();
        d.w.line.before = (string what) { d.w.line.down = d.w.line.down || what == kept; };
        d.run();
        auto late = d.w.line.asked[$ - 1];
        assert(late.url[$ - kept.length .. $] == kept && d.silent);
        // Withdrawn by the one it was for, while nobody could be told.
        if (kept == "ready") d.a.end("uid-a", ADA, d.request);
        else d.b.end("uid-b", BOB, d.request);
        d.restart();
        d.w.line.before = null;
        d.w.line.down = false;
        assert(d.w.line.send(late).body == PAIR_REFUSED && d.silent);
        d.run();
        d.run();
        assert(over(d.ofA.state) && over(d.ofB.state) && d.silent);
    }
}

// Nobody is signed in to both servers: the request goes over as a text, and each manager tells the other a code.
unittest
{
    foreach (i, addresses; [[null, THERE], [HERE, null]])
    {
        auto d = new Duo("hand", addresses[0], addresses[1]);
        scope (exit) d.close();
        d.ask();
        const text = d.a.text("uid-a", ADA, d.request);
        assert(text.startsWith("hc_access_") && refusal(d.b.open("uid-b", BOB, "hc_access_x")) == "mismatch" && refusal(d.b.open("uid-b", BOB, "")) == "mismatch");
        assert(d.b.open("uid-b", BOB, "  " ~ text ~ "\n").request == d.request && d.ofB.state == "asked" && !d.ofB.code.length);
        // Granted by somebody who could not check who asks, it is no consent yet: it begins a setup that lasts an hour.
        const stale = d.ofB.terms;
        assert(refusal(enter(d.b, "uid-b", BOB, d.request, "AAAA-AAAA-AAAA-AAAA")) == "over");
        d.grant();
        assert(d.ofB.state == "pending" && d.ofB.missing == ["check", "their_check"] && d.ofB.code.length == 19 && d.ofB.code_until == (d.w.now + 1.hours).timestamp);
        if (addresses[0] is null)
        {
            // Only the side that granted can be reached: its manager gives a text back, so that the other knows where to connect.
            d.run();
            assert(!d.w.line.asked.length);
            d.a.open("uid-a", ADA, d.b.text("uid-b", BOB, d.request));
        }
        d.run();
        const codeA = d.ofA.code, codeB = d.ofB.code;
        assert(codeA.length == 19 && codeA != codeB && d.ofA.peer.title == "Beta" && d.ofA.address == d.b.ownAddress && !d.ofA.checked && d.silent);
        // Each enters what the other is shown. Their own is not it; a sign-in of somebody who does not manage the company is no good.
        d.w.gone["uid-a/2"] = true;
        assert(refusal(enter(d.a, "uid-a", BOB, d.request, codeB)) == "not_manager" && refusal(enter(d.a, "uid-a", ADA, d.request, codeA)) == "wrong_code"
            && refusal(enter(d.b, "uid-b", BOB, d.request, codeB)) == "wrong_code");
        enter(d.a, "uid-a", ADA, d.request, " " ~ codeB.toLower ~ " ");
        d.run();
        d.run();
        assert(d.states == "asked pending" && d.silent && d.ofB.missing == ["check"]);

        // The hour ends. What was granted, checked and told in it is void, and so is a grant of what was shown before.
        const shownThen = d.ofB.terms;
        d.w.now += 1.hours;
        assert(d.states == "asked asked" && !d.ofA.checked && !d.ofA.code.length && refusal(enter(d.b, "uid-b", BOB, d.request, codeA)) == "over");
        assert(refusal(d.b.grant("uid-b", BOB, d.request, shownThen, null)) == "changed" && refusal(d.b.grant("uid-b", BOB, d.request, stale, null)) == "changed");
        d.grant();
        if (addresses[0] is null) d.a.open("uid-a", ADA, d.b.text("uid-b", BOB, d.request));
        d.run();
        assert(d.ofA.code != codeA && d.ofB.code != codeB && refusal(enter(d.b, "uid-b", BOB, d.request, codeA)) == "wrong_code" && refusal(enter(d.a, "uid-a", ADA, d.request, codeB)) == "wrong_code");

        // It ends just as the two servers are beginning: the one that asked has committed, the other cannot any more, and nothing passes.
        enter(d.a, "uid-a", ADA, d.request, d.ofB.code);
        enter(d.b, "uid-b", BOB, d.request, d.ofA.code);
        d.w.line.before = (string what) { if (what == "done") d.w.now += 1.hours; };
        d.w.line.after = (string what) { if (what == "ready") d.w.now += 1.hours; };
        d.run();
        d.w.line.before = d.w.line.after = null;
        assert(d.states == "active asked" && d.silent);
        d.run();
        // Granted once more it is another setup. The one that asked never goes over to that: it ends what it had committed to, and the request with it.
        d.grant();
        d.run();
        assert(d.ofA.state == "active" && d.silent);
        d.w.now += 15.minutes;
        d.run();
        d.run();
        assert(over(d.ofA.state) && over(d.ofB.state) && d.silent, d.states);

        // Asked anew, with both codes entered in time, it is in use.
        d.ask();
        d.b.open("uid-b", BOB, d.a.text("uid-a", ADA, d.request));
        d.grant();
        if (addresses[0] is null) d.a.open("uid-a", ADA, d.b.text("uid-b", BOB, d.request));
        d.run();
        enter(d.b, "uid-b", BOB, d.request, d.ofA.code);
        assert(d.ofB.state == "granted");
        enter(d.a, "uid-a", ADA, d.request, d.ofB.code);
        d.run();
        d.run();
        assert(d.states == "active active" && d.through && !d.ofA.code.length && !d.ofB.code.length);
    }

    // Only one of the two managers is signed in to the other server. The other one uses the code.
    auto d = new Duo("mixed", HERE, null);
    scope (exit) d.close();
    d.ask();
    d.deliver();
    d.checkAtB();
    d.grant();
    d.run();
    assert(d.ofB.state == "granted" && d.ofB.missing == ["their_check"] && d.ofB.code.length && d.ofA.missing == ["check"]);
    enter(d.a, "uid-a", ADA, d.request, d.ofB.code);
    d.run();
    d.run();
    assert(d.through);
}

// Something changes while a manager is looking at the other side: a check of what was shown before does nothing, and does not complete a grant given meanwhile.
unittest
{
    auto d = new Duo("meanwhile", null, THERE);
    scope (exit) d.close();
    d.ask();
    d.deliver();
    d.checkAtA();
    const first = d.ofB.terms, theirs = d.a.carried("uid-a", d.request);
    Access check(string terms) => d.b.check("uid-b", BOB, d.request, terms, theirs.record, theirs.selfAddress);
    // Another manager grants it by hand.
    d.b.grant("uid-b", CAROL, d.request, first, null);
    assert(refusal(check(first)) == "changed" && refusal(check("")) == "changed" && refusal(d.b.checkCode("uid-b", BOB, d.request, first, d.ofA.code)) == "changed");
    d.run();
    assert(d.ofB.state == "pending" && !d.ofB.checked && d.silent);
    // The hour of that setup ends, and it is granted by hand once more.
    const second = d.ofB.terms, code = d.ofA.code;
    d.w.now += 1.hours;
    assert(d.ofB.state == "asked" && refusal(check(second)) == "changed");
    d.b.grant("uid-b", CAROL, d.request, d.ofB.terms, null);
    assert(refusal(check(second)) == "changed" && refusal(d.b.checkCode("uid-b", BOB, d.request, second, code)) == "changed" && d.ofB.state == "pending");
    // Checked as it now is, that grant is complete.
    d.checkAtA();
    assert(check(d.ofB.terms).state == "granted");
    d.run();
    d.run();
    assert(d.states == "active active" && d.through);
}

// A request in the wrong hands, and a false server.
unittest
{
    auto d = new Duo("thief", HERE, null);
    scope (exit) d.close();
    d.ask();
    const leaked = d.a.text("uid-a", ADA, d.request);
    // Somebody takes the request to a server of their own that says it is the one asked, grants it there and connects.
    auto thief = d.w.open("B", null, d.w.base ~ "-thief.db");
    auto loot = new Box;
    thief.use("uid-b", "chat", loot);
    thief.open("uid-b", BOB, leaked);
    thief.grant("uid-b", BOB, d.request, thief.list("uid-b")[0].terms, null);
    thief.turn("uid-b");
    assert(d.ofA.missing == ["check", "their_check"] && !d.ofA.checked && d.w.notices[$ - 1].canFind("(not yet checked)"));
    // All they can do with a code is to know it. The one that the manager of the company asked is shown, and tells, is another.
    d.b.open("uid-b", BOB, leaked);
    d.grant();
    const told = d.ofB.code;
    assert(told != thief.list("uid-b")[0].code && refusal(enter(d.a, "uid-a", ADA, d.request, told)) == "wrong_code");
    // Saying that it is over ends nothing either, as long as nobody has checked who says so.
    thief.end("uid-b", BOB, d.request);
    d.w.now += 16.seconds;
    thief.turn("uid-b");
    assert(d.ofA.state == "asked" && d.ofA.trouble.length);
    // The right server comes, its code is entered, and the other's key is of no use from then on.
    d.run();
    enter(d.a, "uid-a", ADA, d.request, told);
    enter(d.b, "uid-b", BOB, d.request, d.ofA.code);
    thief.turn("uid-b");
    d.run();
    d.run();
    assert(d.through && !loot.got.length && d.states == "active active");

    // A request made up at the server of the company asked, in the name of another: that one's own server knows nothing of it.
    auto forger = d.w.open("A", HERE, d.w.base ~ "-forger.db");
    d.w.line.at[HERE] = d.a;
    bool again;
    d.a.end("uid-a", ADA, d.request);
    d.run();
    const forged = forger.ask("uid-a", ADA, Party("B", "uid-b"), OPERATIONS, OPERATIONS, "beta", again).request;
    assert(d.b.deliver("uid-b", CAROL, forger.carried("uid-a", forged).record) && d.ofB.state == "asked");
    d.request = forged;
    import std.exception : collectExceptionMsg;

    assert(collectExceptionMsg(d.checkAtB()) == "No such request.");
    d.grant();
    d.run();
    assert(d.ofB.state == "pending" && !d.ofB.checked && d.boxB.got.length == 1);
    // A record of another request, one with another key in it, or one from another address than was approved, is no check.
    const honest = d.a.ask("uid-a", ADA, Party("B", "uid-b"), OPERATIONS, OPERATIONS, "beta", again).request;
    const genuineOne = d.a.carried("uid-a", honest);
    assert(refusal(d.b.check("uid-b", BOB, forged, d.ofB.terms, genuineOne.record, HERE)) == "mismatch" && refusal(d.b.check("uid-b", BOB, forged, d.ofB.terms, "{}", HERE)) == "mismatch"
        && refusal(d.b.check("uid-b", BOB, forged, d.ofB.terms, forger.carried("uid-a", forged).record, THERE)) == "bad_address");
    // While a grant is waiting, another request in the same name does not take its place. Refused, it makes room.
    assert(refusal(d.b.deliver("uid-b", CAROL, genuineOne.record)) == "open_request");
    d.b.end("uid-b", BOB, forged);
    assert(d.b.deliver("uid-b", CAROL, genuineOne.record) && refusal(d.b.deliver("uid-b", CAROL, forger.carried("uid-a", forged).record)) == "over");
    assert(refusal(d.a.deliver("uid-a", ADA, genuineOne.record)) == "same_server");
    // Only whoever belongs to the company it names can lay it there.
    d.w.company("B", "uid-o", "other", "Other");
    assert(refusal(d.b.deliver("uid-o", CAROL, genuineOne.record)) == "mismatch");
}

// Both ask at once. One request stays, the same on both sides, and the other never comes back.
unittest
{
    bool[bool] seen;
    foreach (round; 0 .. 40)
    {
        auto d = new Duo("crossed", null, THERE);
        scope (exit) d.close();
        bool again;
        const ofA = d.a.ask("uid-a", ADA, Party("B", "uid-b"), OPERATIONS, OPERATIONS, null, again).request;
        const ofB = d.b.ask("uid-b", BOB, Party("A", "uid-a"), OPERATIONS, OPERATIONS, null, again).request;
        const first = ofA < ofB;
        if (first in seen) continue;
        seen[first] = true;
        const recordA = d.a.carried("uid-a", ofA).record, recordB = d.b.carried("uid-b", ofB).record;
        assert(d.b.deliver("uid-b", CAROL, recordA) == first && d.a.deliver("uid-a", CAROL, recordB) != first);
        assert(d.b.deliver("uid-b", CAROL, recordA) == first && d.a.deliver("uid-a", CAROL, recordB) != first);
        const stays = first ? ofA : ofB, goes = first ? ofB : ofA;
        foreach (side; [d.a.list("uid-a"), d.b.list("uid-b")])
            foreach (one; side) assert(one.request == stays ? one.state == "asked" : over(one.state) && one.crossed == stays);
        auto asker = first ? d.a : d.b, granter = first ? d.b : d.a;
        const uidAsker = first ? "uid-a" : "uid-b", uidGranter = first ? "uid-b" : "uid-a";
        const here = asker.carried(uidAsker, stays), there = granter.carried(uidGranter, stays);
        asker.check(uidAsker, ADA, stays, shown(asker, uidAsker, stays), there.record, there.selfAddress);
        granter.check(uidGranter, BOB, stays, shown(granter, uidGranter, stays), here.record, here.selfAddress);
        foreach (one; granter.list(uidGranter))
            if (one.request == stays) granter.grant(uidGranter, BOB, stays, one.terms, null);
        d.run();
        d.run();
        assert(!d.a.between("uid-a", "B", "uid-b").isNull && !d.b.between("uid-b", "A", "uid-a").isNull && d.a.between("uid-a", "B", "uid-b").get.pair == stays);
        asker.end(uidAsker, ADA, stays);
        d.run();
        d.run();
        assert(d.a.rows("state='active'").length == 0 && d.b.rows("state='active'").length == 0);
        assert(refusal(d.b.grant("uid-b", BOB, goes, "", null)) == "over" && refusal(d.a.grant("uid-a", ADA, goes, "", null)) == "over");
        if (seen.length == 2) break;
    }
    // When the other's request is there already, asking is answered with that one: there is nothing to settle.
    auto d = new Duo("answered", null, THERE);
    scope (exit) d.close();
    d.ask();
    d.deliver();
    bool again;
    assert(d.b.ask("uid-b", BOB, Party("A", "uid-a"), OPERATIONS, OPERATIONS, null, again).request == d.request && again && d.b.list("uid-b").length == 1);
}

// What the line between two servers does to access that is in use, and who may stand at its other end.
unittest
{
    import std.algorithm : all, count;
    import std.exception : collectExceptionMsg;
    import std.file : copy;

    // Whatever answer is lost, what was begun is finished at the next contact, and everything arrives once.
    foreach (lost; ["hello", "prepare", "done", "exchange", "ready"])
    {
        auto d = new Duo("lost", lost == "ready" ? HERE : null, lost == "ready" ? null : THERE);
        scope (exit) d.close();
        d.arrange();
        d.w.line.lose = lost;
        d.run();
        assert(d.w.line.lose is null);
        foreach (i; 0 .. 3) d.run();
        assert(d.states == "active active" && d.through, lost ~ " " ~ d.states);
    }

    auto d = new Duo("line", null, THERE);
    scope (exit) d.close();
    d.arrange();
    d.run();
    d.run();
    assert(d.through);
    // The side that is connected to never asks: it waits to be asked, and is asked every little while.
    auto line = d.w.line;
    line.asked = null;
    d.b.wire = null;
    d.boxB.send("alpha", "b2", "PRIVATE two");
    d.b.turn("uid-b");
    assert(!line.asked.length && d.boxA.got.length == 1);
    d.run();
    assert(d.boxA.got.length == 2 && line.asked.all!(x => x.url.startsWith(THERE ~ "/api/peer/")));
    // The other server is away. What waits keeps waiting, and is asked about again only after a while.
    line.asked = null;
    line.down = true;
    d.boxA.send("beta", "a2", "PRIVATE two");
    d.run();
    d.a.turn("uid-a");
    assert(line.asked.length == 1 && d.boxA.left("beta") == 1 && d.ofA.trouble == "The other server does not answer." && d.a.named("uid-a", "beta").get.trouble.length);
    line.down = false;
    d.a.turn("uid-a");
    assert(line.asked.length == 1);
    d.run();
    assert(d.boxB.got.count("alpha a2 PRIVATE two") == 1 && !d.ofA.trouble.length);
    // What the other side can neither take nor refuse just now is offered again the next time, and not in a hurry.
    d.boxB.broken = true;
    d.boxA.send("beta", "a3", "PRIVATE three");
    line.asked = null;
    d.run();
    d.a.turn("uid-a");
    assert(line.asked.length == 2 && d.boxA.left("beta") == 1);
    d.boxB.broken = false;
    d.run();
    assert(d.boxB.got[$ - 1] == "alpha a3 PRIVATE three" && !d.boxA.left("beta"));

    // What was said once is good for that once. Without a greeting nothing is exchanged, and a greeting gives away nothing.
    assert(!d.b.expecting(d.request));
    foreach (x; line.asked.dup)
    {
        const said = line.send(x);
        assert(x.url[$ - 5 .. $] == "hello" ? said.status == 200 && parseJsonString(said.body)["commands"].type == Json.Type.undefined : said.body == PAIR_REFUSED);
    }
    assert(d.b.expecting(d.request) && !d.b.expecting("another") && !d.a.expecting(d.request));
    // Nothing of a request tells an outsider more than that it was refused.
    foreach (body; ["", "{}", "not json", `{"request":"` ~ d.request ~ `"}`, `{"request":"` ~ d.request ~ `","word":"x","state":"active"}`])
        foreach (what; ["hello", "prepare", "ready", "done", "exchange", "nonsense"])
            foreach (proof; ["", "x", signed(secret(), signing(what, d.request, "", body))])
                assert(d.b.answer(what, body, proof) == PeerAnswer(403, PAIR_REFUSED));

    // Another server stands where this one stood. It is greeted, cannot answer for the key, and is sent nothing of the company's.
    auto stranger = d.w.open("Z", null);
    line.at[THERE] = stranger;
    d.boxA.send("beta", "a4", "PRIVATE four");
    line.asked = null;
    d.run();
    assert(line.asked.length == 1 && !line.asked[0].body.canFind("PRIVATE") && d.boxA.left("beta") == 1 && d.ofA.trouble.startsWith("The server at that address does not answer"));
    // One that answers as if all were well fares no better, whatever it says.
    const wrong = newKeys();
    line.instead = (Ask ask) {
        const text = Json(["word": Json(secret()), "state": Json("active"), "checked": Json(true), "agreement": Json(d.a.agreement(d.a.rows("request=?2", d.request)[0]))]).toString;
        return Answer(200, ["x-headcount-proof": signed(wrong.secret, signing("welcome", d.request, parseJsonString(ask.body)["word"].get!string, text))], text);
    };
    line.asked = null;
    d.run();
    assert(line.asked.length == 1 && !line.asked[0].body.canFind("PRIVATE") && d.boxA.left("beta") == 1);
    line.instead = null;
    // A copy of the other server's store, opened by the server the copy turned out to be, holds nothing at all.
    d.b.close();
    const copied = d.w.base ~ "-copy.db";
    copy(d.w.fileOf("B"), copied);
    version (Posix)
    {
        import std.conv : octal;
        import std.file : setAttributes;

        setAttributes(copied, octal!600);
    }
    auto clone = d.w.open("B2", THERE, copied);
    assert(clone.db.execute("SELECT count(*) FROM access").oneValue!long == 0 && !clone.list("uid-b").length);
    line.asked = null;
    d.run1(d.a, "uid-a");
    assert(line.asked.length == 1 && !line.asked[0].body.canFind("PRIVATE") && d.boxA.left("beta") == 1);
    // The original has lost nothing by it, and takes up where it left off.
    d.restartB();
    d.run();
    assert(d.boxB.got[$ - 1] == "alpha a4 PRIVATE four");

    // Ended here while the other server is away: it is told when it is back. Until then it is sent nothing, and gives nothing.
    line.down = true;
    d.a.end("uid-a", ADA, d.request);
    d.boxA.send("beta", "a5", "PRIVATE five");
    d.boxB.send("alpha", "b5", "PRIVATE five");
    d.run();
    assert(d.states == "ended active");
    line.down = false;
    line.asked = null;
    d.run();
    d.run();
    assert(d.states == "ended ended" && line.asked.length == 1 && !line.asked[0].body.canFind("PRIVATE") && d.w.notices[$ - 1].startsWith("uid-b access.ended"));
    // One that stays away is asked no more after a week, and the key kept to tell it with is dropped.
    d.arrange();
    d.run();
    d.run();
    assert(d.states == "active active" && d.boxB.got.canFind("alpha a5 PRIVATE five"));
    line.down = true;
    d.a.end("uid-a", ADA, d.request);
    d.w.now += 8.days;
    line.asked = null;
    d.run();
    d.run();
    assert(!line.asked.length && !d.a.rows("request=?2", d.request)[0].secret.length && d.a.rows("request=?2", d.request)[0].told);
}

// What is refused before anything is laid anywhere; the addresses that count; and a file that is another program's.
unittest
{
    import std.array : replicate;
    import std.conv : to;
    import std.exception : collectExceptionMsg;

    foreach (good; ["https://a.example", "https://a.example:8443", "https://10.0.0.1.example", "https://1.1.1.1", "https://172.32.0.1:8443"]) assert(publicAddress(good) == good, good);
    foreach (none; ["", "http://a.example", "http://127.0.0.1:4780", "https://localhost", "https://x.localhost:1", "https://127.0.0.1", "https://0.0.0.0", "https://a.example/", "https://a.example/x",
            "https://user@a.example", "https://A.example", "https://[::1]", "https://a.example:0", "ftp://a.example", "https://a..example",
            "https://10.0.0.1", "https://172.16.0.1", "https://192.168.0.1:8443", "https://169.254.169.254", "https://100.64.0.1", "https://224.0.0.1", "https://2130706433", "https://127.1",
            "https://0x7f.0.0.1", "https://0x7f000001", "https://010.0.0.1", "https://1.1.1.256", "https://1.1.1.1.1", "https://1.1.1"])
        assert(!publicAddress(none).length, none);

    // Neither server can be reached: there is nobody to connect to. A loopback address is none.
    auto d = new Duo("none", "http://127.0.0.1:4780", "https://127.0.0.1");
    scope (exit) d.close();
    d.ask();
    const record = d.a.carried("uid-a", d.request).record;
    assert(!record.canFind("127.0.0.1") && refusal(d.b.deliver("uid-b", CAROL, record)) == "no_address" && !d.b.list("uid-b").length);
    // A name can turn out to stand for an address inside a private network. Then nothing is sent, and the managers are told why.
    {
        import std.socket : AddressFamily;
        import vibe.core.net : resolveHost;

        import headcount.forge.http : Network;

        auto inside = new Duo("inside", null, THERE);
        scope (exit) inside.close();
        inside.arrange();
        size_t looked;
        auto network = new Network;
        network.lookup = (string host) {
            assert(host == "there.example");
            looked++;
            return resolveHost("192.168.0.7", AddressFamily.UNSPEC, false);
        };
        inside.a.wire = network;
        inside.run();
        assert(looked == 1 && inside.states == "asked granted" && inside.silent && inside.ofA.trouble.canFind("leads to a private network"));
        inside.a.wire = inside.w.line;
        inside.run();
        inside.run();
        assert(inside.through && !inside.ofA.trouble.length);
    }
    // What is not a record is refused whole, and so is one that is over or too long.
    d.b.address = THERE;
    string altered(string key, Json value)
    {
        auto j = parseJsonString(record);
        j[key] = value;
        return j.toString;
    }

    foreach (bad; ["", "{}", "[]", "null", record[1 .. $], altered("v", Json(2)), altered("request", Json("x")), altered("deadline", Json("soon")), altered("permissions", Json(null)),
            altered("asks", Json(null)), altered("setup", Json("x")), altered("role", Json("grants")), altered("padding", Json(replicate("x", 9000)))])
        assert(refusal(d.b.deliver("uid-b", CAROL, bad)) == "mismatch", bad);
    assert(refusal(d.b.deliver("uid-b", CAROL, altered("deadline", Json((d.w.now + 15.days).timestamp)))) == "over"
        && refusal(d.b.deliver("uid-b", CAROL, altered("deadline", Json(d.w.now.timestamp)))) == "over" && refusal(d.b.deliver("uid-b", CAROL, altered("state", Json("withdrawn")))) == "over");
    assert(d.b.deliver("uid-b", CAROL, record) && refusal(d.b.deliver("uid-b", CAROL, altered("deadline", Json((d.w.now + 13.days).timestamp)))) == "mismatch");
    // A newer one of the same company takes the place of one that nobody has looked into.
    const older = d.request;
    d.a.end("uid-a", ADA, older);
    d.ask();
    d.deliver();
    assert(d.b.list("uid-b").length == 2 && d.b.list("uid-b")[0].state == "refused" && d.ofB.state == "asked");
    // Nobody can lay more than a few before a company.
    foreach (n; 0 .. 5)
    {
        const uid = "uid-" ~ n.to!string;
        d.w.company("A", uid, "c" ~ n.to!string, "Company");
        bool again;
        const more = d.a.carried(uid, d.a.ask(uid, ADA, Party("B", "uid-b"), OPERATIONS, OPERATIONS, null, again).request).record;
        assert(n < 4 ? d.b.deliver("uid-b", CAROL, more) : refusal(d.b.deliver("uid-b", CAROL, more)) == "limit");
    }

    d.b.close();
    auto other = Database(d.w.fileOf("B"));
    other.run("PRAGMA application_id=7");
    other.close();
    assert(collectExceptionMsg(new Pairs(d.w.fileOf("B"), "B")) == "The pairs database path points to a different SQLite application.");
}

/**
 * Pairs of companies that have agreed to take commands from each other.
 *
 * Two companies are a pair once somebody who manages each has said so: one makes an invitation for the other, by
 * the IDs that company and its server have for good, and the other accepts it. Sharing a server, or one person
 * being signed in to both, makes no pair.
 *
 * Another server is known here only by what it says of itself, and an invitation can fall into other hands. So
 * between servers an acceptance allows nothing yet. The manager who accepted is shown a code, made from the
 * keys the two servers now hold, and tells it to the manager who invited; only when that one has entered it is
 * the pair in use. Whoever took an invitation up in another's place holds keys that nobody confirms.
 *
 * At acceptance each company gives the other a key, good only for this pair and for the operations agreed. The
 * keys are sent once. After that every request between the two is signed with one, and so is every answer.
 * Before anything of a company's goes to another server, that server has to show, afresh, that it still holds
 * its key. A server put in another's place cannot, and is sent nothing.
 *
 * The side that accepted connects to the side that invited, and what either has for the other travels over
 * that. So the one that can be reached invites, and the other need only reach out.
 *
 * A pair is kept here, in a file of the server's own, and never in a company's database: a copy of a company
 * carries none, and a server that turns out to be a copy drops them all.
 */
module headcount.pairs;

import core.time : days, hours, minutes, seconds;
import std.algorithm : any, canFind, filter;
import std.array : array, join;
import std.datetime.systime : Clock, SysTime;
import std.datetime.timezone : UTC;
import std.regex : ctRegex, matchFirst;
import std.string : strip, toLower;
import std.typecons : Nullable;

import d2sqlite3 : Database;
import vibe.data.json : Json, parseJsonString;

import headcount.company.types : fail, HeadcountError;
import headcount.db : parseTime, timestamp;
import headcount.forge.http : Answer, Ask, Wire;

/// What a company may ask of the one it is paired with. Each is agreed when the pair is made.
immutable string[] OPERATIONS = ["chat"];

/// A company as another one knows it: the two IDs that last, and what it is called.
struct Party
{
    string server; /// its server's ID
    string company; /// its own permanent ID
    string id; /// the ID that names it on its server
    string title;
}

/// One company's side of a pair. Its keys are never part of this.
struct Pair
{
    string pair; /// the same on both sides
    string company; /// the permanent ID of the company on this side
    string name; /// what this company calls the other one
    string state; /// invited, accepting, accepted or unconfirmed (taken up, and waiting for the manager who invited to confirm), active or ended
    string[] operations;
    Party peer;
    bool local; /// the other company is on this server
    bool dials; /// this side connects to the other
    string address; /// where it connects, as the invitation it took up said; empty on the side that is connected to
    string made_at;
    Nullable!string accepted_at, ended_at;
    string trouble; /// why nothing passes just now, when this side connects and could not
    string code; /// what the manager who accepted tells the one who invited, while the pair waits for that
}

/// An invitation just made. Its text is shown once, to be given to whoever manages the other company.
struct Invitation
{
    string pair, text, until;
}

/// What an invitation says, as the server it was given to reads it. Of a company on another server it is only what the text claims.
struct Offer
{
    string pair;
    Party from; /// the company that invites
    string address; /// where the other server says it is reached; empty when the company is on this server
    string until;
    string[] operations;
    bool local; /// the company that invites is on this server, which knows it
}

/// Something one company asks of the other. The ID stays the same however often it is sent.
struct Command
{
    string id, operation;
    Json payload;
}

/// What uses pairs for one operation: it has commands to send, and takes those that arrive.
interface PairUser
{
    /// The commands waiting to go over a pair, oldest first, at most so many.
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

/// The header a request between servers is signed in, and its answer.
enum PROOF = "X-Headcount-Proof";
/// The header that names the pair a request between servers is for, so that it can be turned away before it is read.
enum PAIR = "X-Headcount-Pair";
/// What a server is told that asked for something it may not have, whatever it was and whyever not.
enum PAIR_REFUSED = `{"error":"Pair request refused."}`;

private enum INVITATION = "hc_pair_";
private enum OVER = "That invitation is over. Ask for a new one.";
private enum LAPSED = "That acceptance was not confirmed within the hour, and is over. Make a new invitation.";
private enum WRONG_CODE = "That is not the code the other company's manager is shown. If theirs was refused, somebody else took the invitation up: make a new one.";
private enum INVITED_FOR = 15.minutes, GREETING_FOR = 60.seconds, POLL = 3.seconds, AFTER_FAILURE = 10.seconds, TELLING_FOR = 7.days, CONFIRMED_WITHIN = 1.hours;
private enum BATCH = 32;
private enum STORE_ID = 0x48435052;
private enum SCHEMA = `
CREATE TABLE IF NOT EXISTS pairs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pair TEXT NOT NULL, server TEXT NOT NULL, company TEXT NOT NULL, name TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('invited','accepting','accepted','unconfirmed','active','ended')),
  operations TEXT NOT NULL,
  peer_server TEXT NOT NULL, peer_company TEXT NOT NULL, peer_id TEXT, peer_title TEXT,
  address TEXT, ours TEXT, theirs TEXT, secret TEXT, secret_until TEXT, confirm_until TEXT, confirmed_by TEXT,
  told INTEGER NOT NULL DEFAULT 1,
  made_by TEXT NOT NULL, made_at TEXT NOT NULL, accepted_at TEXT, ended_at TEXT, ended_by TEXT,
  UNIQUE (pair, company)
);`;

private string secret()
{
    import std.base64 : Base64URLNoPadding;
    import vibe.crypto.cryptorand : secureRNG;

    ubyte[32] bytes;
    secureRNG.read(bytes[]);
    return Base64URLNoPadding.encode(bytes[]).idup;
}

private bool isSecret(string s) => !s.matchFirst(ctRegex!`^[A-Za-z0-9_-]{43}$`).empty;

// What a message is signed with: its kind and all that it must not be parted from, under a key.
private string proofOf(string key, string[] parts...)
{
    import std.digest : LetterCase, toHexString;
    import std.digest.hmac : hmac;
    import std.digest.sha : SHA256;
    import std.string : representation;

    return parts.join("\n").representation.hmac!SHA256(key.representation).toHexString!(LetterCase.lower).idup;
}

// What the two managers compare. It is the same on both servers only when they hold the same two keys for the same pair.
private string codeOf(string invitersKey, string acceptersKey, string pair)
{
    import std.digest.hmac : hmac;
    import std.digest.sha : SHA256;
    import std.string : representation;

    enum LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // none that is easily taken for another
    const digest = ("confirm\n" ~ pair).representation.hmac!SHA256((invitersKey ~ "\n" ~ acceptersKey).representation);
    char[] code;
    foreach (i; 0 .. 12)
    {
        if (i && i % 4 == 0) code ~= '-';
        code ~= LETTERS[digest[i] & 31];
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

// Whether two secrets are the same, in a time that does not tell how alike they are.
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

// What another server calls its company is kept to a length worth showing.
private string shown(string name) => name.length > 128 ? name[0 .. 128] : name;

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

final class Pairs
{
    /// How another server is reached. Null where none can be: pairs on this server still work.
    Wire wire;
    /// Where other servers reach this one.
    string address;
    /// A company of this server, by its permanent ID; a `Party` with no ID when there is none.
    Party delegate(string company) party;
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
    // What a server that greeted this one was told to say next, and until when.
    private static struct Greeted
    {
        string word;
        SysTime until;
    }

    private Greeted[long] greeted;
    // What has arrived over a pair and still has to be said so.
    private static struct Owed
    {
        string[] taken;
        string[2][] refused;
    }

    private Owed[long] owed;
    // When this side next connects for a pair, and what became of the last time. After one that failed it does not hurry.
    private static struct Next
    {
        SysTime at;
        bool failed;
        string trouble;
    }

    private Next[long] next;
    private bool[long] busy;

    /// Open the pairs of a server. Those another server made are dropped: this one is then a copy, and no party to them.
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
        db.execute("DELETE FROM pairs WHERE server<>?", server);
    }

    /// The ID of the server these pairs are kept for.
    string serverId() const => server;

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

    /// The pair in use between a company and one other, if there is one.
    Nullable!Pair between(string company, string peerServer, string peerCompany)
    {
        auto found = rows("company=?2 AND peer_server=?3 AND peer_company=?4 AND state='active'", company, peerServer, peerCompany);
        return found.length ? Nullable!Pair(view(found[0])) : Nullable!Pair.init;
    }

    // ── what is kept ──

    private static struct Row
    {
        long id;
        string pair, company, name, state, operations, peerServer, peerCompany, peerId, peerTitle;
        Nullable!string address, ours, theirs, secret, secretUntil, confirmUntil;
        bool told;
        string madeAt;
        Nullable!string acceptedAt, endedAt;
    }

    private Row[] rows(Args...)(string where, Args args)
    {
        Row[] list;
        auto found = db.execute(`SELECT id,pair,company,name,state,operations,peer_server,peer_company,peer_id,peer_title,
            address,ours,theirs,secret,secret_until,told,made_at,accepted_at,ended_at,confirm_until FROM pairs WHERE server=?1 AND ` ~ where ~ " ORDER BY id", server, args);
        foreach (r; found)
        {
            Row row;
            row.id = r.peek!long(0);
            row.pair = r.peek!string(1);
            row.company = r.peek!string(2);
            row.name = r.peek!string(3);
            row.state = r.peek!string(4);
            row.operations = r.peek!string(5);
            row.peerServer = r.peek!string(6);
            row.peerCompany = r.peek!string(7);
            row.peerId = r.peek!string(8);
            row.peerTitle = r.peek!string(9);
            row.address = r.peek!(Nullable!string)(10);
            row.ours = r.peek!(Nullable!string)(11);
            row.theirs = r.peek!(Nullable!string)(12);
            row.secret = r.peek!(Nullable!string)(13);
            row.secretUntil = r.peek!(Nullable!string)(14);
            row.told = r.peek!long(15) != 0;
            row.madeAt = r.peek!string(16);
            row.acceptedAt = r.peek!(Nullable!string)(17);
            row.endedAt = r.peek!(Nullable!string)(18);
            row.confirmUntil = r.peek!(Nullable!string)(19);
            list ~= row;
        }
        return list;
    }

    private T transaction(T)(scope T delegate() work)
    {
        db.run("BEGIN IMMEDIATE");
        scope (failure) db.run("ROLLBACK");
        static if (is(T == void)) work();
        else auto result = work();
        db.run("COMMIT");
        static if (!is(T == void)) return result;
    }

    private Pair view(Row r)
    {
        Pair p;
        p.pair = r.pair;
        p.company = r.company;
        p.name = r.name;
        p.state = r.state;
        foreach (o; parseJsonString(r.operations)) p.operations ~= o.get!string;
        p.peer = Party(r.peerServer, r.peerCompany, r.peerId, r.peerTitle);
        p.local = r.peerServer == server;
        p.dials = !r.address.isNull;
        p.address = r.address.get(null);
        p.made_at = r.madeAt;
        p.accepted_at = r.acceptedAt;
        p.ended_at = r.endedAt;
        if (auto n = r.id in next)
            if (r.state == "active" || r.state == "unconfirmed") p.trouble = n.trouble;
        if (r.state == "unconfirmed" && !r.ours.isNull && !r.theirs.isNull) p.code = codeOf(r.theirs.get, r.ours.get, r.pair);
        return p;
    }

    /// A company's pairs, the oldest first: those waiting to be accepted, those in use and those that are over.
    Pair[] list(string company)
    {
        Pair[] every;
        foreach (r; rows("company=?2", company)) every ~= view(r);
        return every;
    }

    /// The pair a company calls by a name, if it is in use.
    Nullable!Pair named(string company, string name)
    {
        auto found = rows("company=?2 AND name=?3 AND state='active'", company, name.toLower);
        return found.length ? Nullable!Pair(view(found[0])) : Nullable!Pair.init;
    }

    private Party own(string company)
    {
        auto us = party is null ? Party.init : party(company);
        if (!us.company.length) fail("This server has no such company.");
        return us;
    }

    // A name is what a company's people write before the colon to mean the other one: not its own, and no other pair's.
    private string checkedName(Party us, string name, string otherwise)
    {
        name = name.strip.toLower;
        if (!name.length) name = otherwise.toLower;
        if (name.matchFirst(ctRegex!`^[a-z0-9][a-z0-9._-]{0,63}$`).empty)
            fail("Give the pair a name: what your people write before the colon to mean the other company. Letters, digits, dots, dashes and underscores, at most 64.");
        if (name == us.id.toLower) fail("The pair needs a name that is not your own company's ID.");
        if (rows("company=?2 AND name=?3 AND state<>'ended'", us.company, name).length) fail("Another of your pairs is called " ~ name ~ ". Give this one a name of its own.");
        return name;
    }

    private static string checkedOperations(const string[] asked)
    {
        if (!asked.length) return `["chat"]`;
        Json[] list;
        foreach (o; OPERATIONS)
            if (asked.canFind(o)) list ~= Json(o);
        if (list.length != asked.length) fail("A pair can be made for: " ~ OPERATIONS.join(", ") ~ ".");
        return Json(list).toString;
    }

    // ── making a pair ──

    /**
     * Invite a company to pair with one of this server's, for whoever manages that one. The invitation is for the
     * company named by its two lasting IDs and for no other; `them.server` empty means this server. It can be
     * taken up once, within a quarter of an hour, and until it is nothing may pass.
     */
    Invitation invite(string company, string by, Party them, string name, const string[] operations)
    {
        import std.base64 : Base64URLNoPadding;
        import std.string : representation;
        import std.uuid : randomUUID;

        const us = own(company);
        if (!them.server.length) them.server = server;
        if (!them.company.length || them.company.length > 64 || them.server.length > 64) fail("Name the company to pair with by its server's ID and its own permanent ID.");
        if (them.server == server && them.company == us.company) fail("A company cannot be paired with itself.");
        Party known;
        if (them.server == server) known = own(them.company);
        else if (!address.length) fail("This server has no address another server could reach it at.");
        const allowed = checkedOperations(operations);
        return transaction({
            foreach (r; rows("company=?2 AND peer_server=?3 AND peer_company=?4 AND state<>'ended'", us.company, them.server, them.company))
            {
                if (r.state != "invited" && r.state != "accepted") fail("These two companies are already paired, as " ~ r.name ~ ". End that pair first.");
                // A newer invitation takes the place of one not yet taken up, and of one taken up that nobody confirmed.
                db.execute("UPDATE pairs SET state='ended', secret=NULL, secret_until=NULL, ended_at=?, ended_by=? WHERE id=?", clock().timestamp, by, r.id);
            }
            const called = checkedName(us, name, known.id);
            const pair = randomUUID().toString, word = secret(), until = (clock() + INVITED_FOR).timestamp;
            db.execute(`INSERT INTO pairs (pair,server,company,name,state,operations,peer_server,peer_company,peer_id,peer_title,secret,secret_until,made_by,made_at)
                VALUES (?,?,?,?,'invited',?,?,?,?,?,?,?,?,?)`, pair, server, us.company, called, allowed, them.server, them.company, known.id, known.title,
                word, until, by, clock().timestamp);
            auto from = Json(["server": Json(server), "company": Json(us.company), "id": Json(us.id), "title": Json(us.title), "address": Json(address)]);
            auto meant = Json(["server": Json(them.server), "company": Json(them.company)]);
            auto told = Json(["v": Json(1), "pair": Json(pair), "secret": Json(word), "until": Json(until), "operations": parseJsonString(allowed), "from": from, "to": meant]);
            return Invitation(pair, INVITATION ~ Base64URLNoPadding.encode(told.toString.representation).idup, until);
        });
    }

    /**
     * Take up an invitation, for whoever manages the company it was made for. It is looked at here before
     * anything is asked of the server that made it: one made for another company, or for a company on another
     * server, is refused. Asked again after an answer was lost, it finishes the same pair. Taken up from another
     * server, the pair then waits for the manager who invited to confirm it by the code this one is shown.
     */
    Pair accept(string company, string by, string invitation, string name)
    {
        const us = own(company);
        string word;
        const offer = parsed(us, invitation, word);
        const pair = offer.pair, until = offer.until, reach = offer.address, from = offer.from;
        const allowed = checkedOperations(offer.operations);

        auto mine = rows("pair=?2 AND company=?3", pair, us.company);
        if (mine.length && (mine[0].state == "active" || mine[0].state == "unconfirmed")) return view(mine[0]);
        if (mine.length && mine[0].state != "accepting") fail(OVER);
        const expires = parseTime(until);
        if (!mine.length && (expires.isNull || expires.get <= clock())) fail(OVER);

        if (from.server == server)
        {
            // Both companies are here: nothing is sent anywhere, and both sides are made at once or not at all.
            return transaction({
                auto theirs = rows("pair=?2 AND company=?3 AND state='invited' AND peer_server=?1 AND peer_company=?4", pair, from.company, us.company);
                if (!theirs.length || theirs[0].secret.isNull || !same(theirs[0].secret.get, word)) fail(OVER);
                const good = parseTime(theirs[0].secretUntil.get);
                if (good.isNull || good.get <= clock()) fail(OVER);
                const called = checkedName(us, name, from.id);
                const one = secret(), other = secret(), at = clock().timestamp;
                db.execute("UPDATE pairs SET state='active', ours=?, theirs=?, peer_id=?, peer_title=?, secret=NULL, secret_until=NULL, accepted_at=? WHERE id=?",
                    one, other, us.id, us.title, at, theirs[0].id);
                db.execute(`INSERT INTO pairs (pair,server,company,name,state,operations,peer_server,peer_company,peer_id,peer_title,ours,theirs,made_by,made_at,accepted_at)
                    VALUES (?,?,?,?,'active',?,?,?,?,?,?,?,?,?,?)`, pair, server, us.company, called, theirs[0].operations, server, from.company, from.id, from.title,
                    other, one, by, at, at);
                return view(rows("pair=?2 AND company=?3", pair, us.company)[0]);
            });
        }

        if (reach.matchFirst(ctRegex!`^(https://[a-z0-9.-]+(:[0-9]{1,5})?|http://(127\.0\.0\.1|localhost)(:[0-9]{1,5})?)$`).empty) fail(UNREADABLE);
        if (wire is null) fail("This server cannot reach other servers.");
        if (!mine.length)
        {
            // The key this company issues is made once, so that asking again asks for the same pair.
            transaction({
                foreach (r; rows("company=?2 AND peer_server=?3 AND peer_company=?4 AND state<>'ended'", us.company, from.server, from.company))
                {
                    if (r.state != "accepting") fail("These two companies are already paired, as " ~ r.name ~ ". End that pair first.");
                    // A newer invitation takes the place of one whose acceptance was never finished.
                    db.execute("UPDATE pairs SET state='ended', ours=NULL, theirs=NULL, secret=NULL, secret_until=NULL, ended_at=?, ended_by=? WHERE id=?",
                        clock().timestamp, by, r.id);
                }
                const called = checkedName(us, name, from.id);
                db.execute(`INSERT INTO pairs (pair,server,company,name,state,operations,peer_server,peer_company,peer_id,peer_title,address,ours,secret,secret_until,made_by,made_at)
                    VALUES (?,?,?,?,'accepting',?,?,?,?,?,?,?,?,?,?,?)`, pair, server, us.company, called, allowed, from.server, from.company, from.id, from.title,
                    reach, secret(), word, until, by, clock().timestamp);
            });
            mine = rows("pair=?2 AND company=?3", pair, us.company);
        }
        const row = mine[0];
        const asked = Json(["pair": Json(pair), "server": Json(server), "company": Json(us.company), "id": Json(us.id), "title": Json(us.title),
            "key": Json(row.ours.get)]).toString;
        enum SILENT = "The other server did not confirm. Nothing passes yet: try the same invitation again.";
        Answer answer;
        try answer = wire.send(Ask("POST", row.address.get ~ "/api/peer/accept", ["Content-Type": "application/json", PROOF: proofOf(row.secret.get, "accept", asked)], asked));
        catch (Exception) fail(SILENT);
        // A server that keeps silent to strangers says so with a 404.
        if (answer.status == 403 || answer.status == 404) fail("The other server refused. The invitation may be over, or made for another company: ask for a new one.");
        if (answer.status != 200 || !same(answer.header(PROOF.toLower), proofOf(row.secret.get, "accepted", pair, answer.body))) fail(SILENT);
        Json said;
        try said = parseJsonString(answer.body);
        catch (Exception) fail(SILENT);
        if (said.str("server") != from.server || said.str("company") != from.company || !isSecret(said.str("key"))) fail(SILENT);
        db.execute("UPDATE pairs SET state='unconfirmed', theirs=?, peer_id=?, peer_title=?, secret=NULL, secret_until=NULL WHERE id=? AND state='accepting'",
            said.str("key"), shown(said.str("id")), shown(said.str("title")), row.id);
        return view(rows("id=?2", row.id)[0]);
    }

    private enum UNREADABLE = "That is not an invitation to pair.";

    // What the text of an invitation says, and the word it carries. One made for another company, or for a company on another server, is refused.
    private Offer parsed(const Party us, string invitation, out string word)
    {
        import std.base64 : Base64URLNoPadding;

        Json told;
        invitation = invitation.strip;
        if (invitation.length < INVITATION.length || invitation[0 .. INVITATION.length] != INVITATION) fail(UNREADABLE);
        const packed = invitation[INVITATION.length .. $];
        // No unpadded base64 is one character over a multiple of four, and the library's decoder writes outside its buffer for such a text.
        if (packed.length % 4 == 1) fail(UNREADABLE);
        try told = parseJsonString(cast(string) Base64URLNoPadding.decode(packed));
        catch (Exception) fail(UNREADABLE);
        if (told.type != Json.Type.object || told["from"].type != Json.Type.object || told["to"].type != Json.Type.object) fail(UNREADABLE);
        const pair = told.str("pair"), until = told.str("until"), reach = told["from"].str("address");
        word = told.str("secret");
        const from = Party(told["from"].str("server"), told["from"].str("company"), shown(told["from"].str("id")), shown(told["from"].str("title")));
        if (told["v"].type != Json.Type.int_ || told["v"].get!long != 1 || !pair.length || pair.length > 64 || !isSecret(word) || !from.server.length
            || !from.company.length || told["operations"].type != Json.Type.array) fail(UNREADABLE);
        string[] wanted;
        foreach (o; told["operations"])
        {
            if (o.type != Json.Type.string) fail(UNREADABLE);
            wanted ~= o.get!string;
        }
        if (told["to"].str("server") != server || told["to"].str("company") != us.company) fail("This invitation is for another company.");
        checkedOperations(wanted);
        return Offer(pair, from, reach, until, wanted, from.server == server);
    }

    /**
     * What an invitation says, for whoever manages the company it was given to, before they take it up. Nothing
     * is asked of the server that made it, and nothing is changed. Of a company on this server it says what this
     * server knows. Of one on another server it says only what the text claims: who that really is, is settled
     * when the manager who invited confirms the code.
     */
    Offer read(string company, string invitation)
    {
        const us = own(company);
        string word;
        auto offer = parsed(us, invitation, word);
        auto mine = rows("pair=?2 AND company=?3", offer.pair, us.company);
        if (mine.length && mine[0].state != "accepting" && mine[0].state != "active" && mine[0].state != "unconfirmed") fail(OVER);
        const expires = parseTime(offer.until);
        if (!mine.length && (expires.isNull || expires.get <= clock())) fail(OVER);
        if (offer.local)
        {
            auto theirs = rows("pair=?2 AND company=?3 AND peer_server=?1 AND peer_company=?4", offer.pair, offer.from.company, us.company);
            const known = party is null ? Party.init : party(offer.from.company);
            if (!theirs.length || !known.company.length) fail(OVER);
            if (theirs[0].state == "invited")
            {
                const good = theirs[0].secretUntil.isNull ? Nullable!SysTime.init : parseTime(theirs[0].secretUntil.get);
                if (theirs[0].secret.isNull || !same(theirs[0].secret.get, word) || good.isNull || good.get <= clock()) fail(OVER);
            }
            else if (!mine.length) fail(OVER);
            offer.from = known;
            offer.address = null;
        }
        return offer;
    }

    // Whether an acceptance has waited too long for the manager who invited to confirm it.
    private bool overdue(const Row row)
    {
        const until = row.confirmUntil.isNull ? Nullable!SysTime.init : parseTime(row.confirmUntil.get);
        return until.isNull || until.get <= clock();
    }

    /**
     * Confirm an acceptance that came from another server, for whoever manages the company that invited: by the
     * code the manager who accepted is shown there, and has told. It is the code of the keys this server holds
     * only if the server that took the invitation up is the one that manager is signed in to. Until it is
     * entered here, within the hour, nothing passes either way.
     */
    Pair confirm(string company, string pair, string code, string by)
    {
        auto mine = rows("pair=?2 AND company=?3 AND address IS NULL AND state='accepted' AND ours IS NOT NULL AND theirs IS NOT NULL", pair, company);
        if (!mine.length) fail("No acceptance of that pair waits to be confirmed here.");
        const row = mine[0];
        if (overdue(row))
        {
            db.execute("UPDATE pairs SET state='ended', secret=NULL, secret_until=NULL, ended_at=?, ended_by='nobody confirming it in time' WHERE id=? AND state='accepted'",
                clock().timestamp, row.id);
            fail(LAPSED);
        }
        if (!same(plainCode(code), plainCode(codeOf(row.ours.get, row.theirs.get, pair)))) fail(WRONG_CODE);
        db.execute("UPDATE pairs SET state='active', accepted_at=?, confirmed_by=? WHERE id=? AND state='accepted'", clock().timestamp, by, row.id);
        return view(rows("id=?2", row.id)[0]);
    }

    /**
     * End a pair, for whoever manages either company. Nothing more is taken over it from then on. The other
     * side is told when it can be; one that cannot be told finds out when it next asks. A side that connects
     * keeps trying to tell the other for a week.
     */
    Pair end(string company, string pair, string by)
    {
        auto mine = rows("pair=?2 AND company=?3", pair, company);
        if (!mine.length) fail("No such pair.");
        const row = mine[0];
        // One that connects has still to say so to the other, and keeps its keys to say it with.
        const agreed = row.state == "active" || row.state == "accepted" || row.state == "unconfirmed";
        const telling = agreed && !row.address.isNull;
        if (row.state != "ended")
            transaction({
                const at = clock().timestamp;
                db.execute("UPDATE pairs SET state='ended', secret=NULL, secret_until=NULL, ended_at=?, ended_by=?, told=? WHERE id=?", at, by, telling ? 0 : 1, row.id);
                if (row.peerServer == server)
                    db.execute("UPDATE pairs SET state='ended', ours=NULL, theirs=NULL, secret=NULL, secret_until=NULL, ended_at=?, ended_by='the other company' WHERE pair=? AND company=? AND state<>'ended'",
                        at, pair, row.peerCompany);
                // One that is connected to keeps its keys until asked, to say so in a way the other can believe.
                if (row.peerServer == server || !agreed) db.execute("UPDATE pairs SET ours=NULL, theirs=NULL WHERE id=?", row.id);
            });
        greeted.remove(row.id);
        owed.remove(row.id);
        next.remove(row.id);
        if (telling) pass(company, pair);
        return view(rows("id=?2", row.id)[0]);
    }

    // ── what another server asks ──

    private static PeerAnswer no() => PeerAnswer(403, PAIR_REFUSED);

    /**
     * Answer another server: `accept` takes up an invitation, `hello` shows each side the other still holds its
     * key, `exchange` carries commands both ways. Whatever is wrong with a request, it is refused in the same words.
     */
    PeerAnswer answer(string what, string body, string proof)
    {
        try
        {
            const asked = parseJsonString(body);
            const pair = asked.str("pair");
            if (!pair.length || !proof.length) return no;
            switch (what)
            {
            case "accept":
                return accepted(pair, asked, body, proof);
            case "hello":
                return greet(pair, asked, body, proof);
            case "exchange":
                return exchanged(pair, asked, body, proof);
            default:
                return no;
            }
        }
        catch (Exception) return no;
    }

    /// Whether a server that greeted this one a moment ago is still to say what it has for a pair. Only then is more than a few lines read from it.
    bool expecting(string pair)
    {
        if (!pair.length || pair.length > 64) return false;
        foreach (r; rows("pair=?2 AND address IS NULL AND peer_server<>?1 AND state='active'", pair))
            if (auto g = r.id in greeted) return g.until > clock();
        return false;
    }

    // The side that invited. An invitation is good for the company it names, once; asked again by the same one it says the same again.
    // Taking it up allows nothing: the pair is in use only when the manager who invited has confirmed who took it up.
    private PeerAnswer accepted(string pair, const Json asked, string body, string proof)
    {
        return transaction({
            auto found = rows("pair=?2 AND address IS NULL AND peer_server<>?1 AND state IN ('invited','accepted','active') AND secret IS NOT NULL", pair);
            if (!found.length || !same(proof, proofOf(found[0].secret.get, "accept", body))) return no;
            const row = found[0], key = asked.str("key");
            if (asked.str("server") != row.peerServer || asked.str("company") != row.peerCompany || !isSecret(key)) return no;
            const us = party is null ? Party.init : party(row.company);
            if (!us.company.length) return no;
            string ours;
            if (row.state == "invited")
            {
                const good = parseTime(row.secretUntil.get);
                if (good.isNull || good.get <= clock()) return no;
                ours = secret();
                db.execute("UPDATE pairs SET state='accepted', ours=?, theirs=?, peer_id=?, peer_title=?, confirm_until=? WHERE id=?", ours, key,
                    shown(asked.str("id")), shown(asked.str("title")), (clock() + CONFIRMED_WITHIN).timestamp, row.id);
            }
            else
            {
                // Its answer may have been lost: whoever shows the key it took the invitation up with is told the same again.
                if (!same(key, row.theirs.get)) return no;
                ours = row.ours.get;
            }
            const said = Json(["server": Json(server), "company": Json(us.company), "id": Json(us.id), "title": Json(us.title), "key": Json(ours)]).toString;
            return PeerAnswer(200, said, proofOf(row.secret.get, "accepted", pair, said));
        });
    }

    // The side that is connected to, greeted by the side that connects. Each shows the other its key over a word the other just made up.
    private PeerAnswer greet(string pair, const Json asked, string body, string proof)
    {
        auto found = rows("pair=?2 AND address IS NULL AND peer_server<>?1 AND state IN ('accepted','active','ended') AND ours IS NOT NULL AND theirs IS NOT NULL", pair);
        const word = asked.str("word");
        if (!found.length || !isSecret(word) || !same(proof, proofOf(found[0].ours.get, "hello", body))) return no;
        const row = found[0];
        // An acceptance nobody confirmed in time is over.
        const lapsed = row.state == "accepted" && overdue(row);
        if (row.state == "ended" || lapsed || asked.yes("ended"))
        {
            // Whichever side ended it, both now know, and the keys have said their last.
            const last = `{"ended":true}`;
            db.execute("UPDATE pairs SET state='ended', ours=NULL, theirs=NULL, secret=NULL, secret_until=NULL, told=1, ended_at=COALESCE(ended_at,?), ended_by=COALESCE(ended_by,?) WHERE id=?",
                clock().timestamp, lapsed ? "nobody confirming it in time" : "the other company", row.id);
            greeted.remove(row.id);
            owed.remove(row.id);
            return PeerAnswer(200, last, proofOf(row.theirs.get, "welcome", word, last));
        }
        // The invitation has done its work once the key made for it is in use.
        if (!row.secret.isNull) db.execute("UPDATE pairs SET secret=NULL, secret_until=NULL WHERE id=?", row.id);
        if (row.state == "accepted")
        {
            // It holds the key, and is told only to wait: whether it is the server that was meant is for a manager to say.
            const wait = `{"unconfirmed":true}`;
            return PeerAnswer(200, wait, proofOf(row.theirs.get, "welcome", word, wait));
        }
        const mine = secret();
        greeted[row.id] = Greeted(mine, clock() + GREETING_FOR);
        const said = Json(["word": Json(mine)]).toString;
        return PeerAnswer(200, said, proofOf(row.theirs.get, "welcome", word, said));
    }

    // The side that is connected to, once greeted: it takes what the other sends and gives what it has for it.
    private PeerAnswer exchanged(string pair, const Json asked, string body, string proof)
    {
        auto found = rows("pair=?2 AND address IS NULL AND peer_server<>?1 AND state='active' AND ours IS NOT NULL AND theirs IS NOT NULL", pair);
        if (!found.length || !same(proof, proofOf(found[0].ours.get, "exchange", body))) return no;
        const row = found[0], word = asked.str("word");
        auto expected = row.id in greeted;
        if (expected is null || !same(expected.word, word) || expected.until <= clock()) return no;
        greeted.remove(row.id);
        const side = view(found[0]);
        settle(side, asked);
        auto said = Json.emptyObject;
        took(side, asked["commands"], said);
        said["commands"] = asJson(waiting(side));
        const text = said.toString;
        return PeerAnswer(200, text, proofOf(row.theirs.get, "answer", word, text));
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

    // Take the commands the other side sent. Each is allowed only what the pair was made for, however often it comes.
    private void took(const Pair side, const Json commands, ref Json said)
    {
        Json[] applied, turned;
        if (commands.type == Json.Type.array)
            foreach (i; 0 .. commands.length)
            {
                const c = commands[i];
                const id = c.str("id"), operation = c.str("operation");
                if (!id.length) continue;
                auto u = side.operations.canFind(operation) ? user(side.company, operation) : null;
                if (u is null)
                {
                    turned ~= Json(["id": Json(id), "why": Json("This pair does not allow that.")]);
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
     * Carry what waits over the pairs of a company. Call it often: it does little when there is nothing to do.
     * Between companies of this server it is done at once. For another server this side connects, apart from
     * the caller, no more often than it should.
     */
    void turn(string company)
    {
        foreach (r; rows("company=?2 AND (state IN ('active','unconfirmed') OR (state='ended' AND told=0))", company))
        {
            if (r.state == "ended")
            {
                // A server that could not be told for a week is asked no more, and the keys kept to tell it with are dropped.
                const since = r.endedAt.isNull ? Nullable!SysTime.init : parseTime(r.endedAt.get);
                if (since.isNull || since.get + TELLING_FOR <= clock())
                {
                    db.execute("UPDATE pairs SET ours=NULL, theirs=NULL, told=1 WHERE id=?", r.id);
                    next.remove(r.id);
                    continue;
                }
            }
            if (r.peerServer == server)
            {
                carry(company, r.pair);
                continue;
            }
            if (r.address.isNull || wire is null || (r.id in busy)) continue;
            if (auto n = r.id in next)
                if (n.at > clock() && (n.failed || r.state != "active" || (!(r.id in owed) && !waiting(view(r)).length))) continue;
            if (aside is null) carry(company, r.pair);
            else apart(r.id, company, r.pair);
        }
    }

    private void carry(string company, string pair)
    {
        foreach (round; 0 .. 8)
            if (!pass(company, pair)) break;
    }

    private void apart(long id, string company, string pair)
    {
        busy[id] = true;
        try
            aside({
                scope (exit) busy.remove(id);
                carry(company, pair);
            });
        catch (Exception) busy.remove(id);
    }

    /**
     * Carry what waits over one pair, once. Between companies of this server it is handed across; to another
     * server this side connects, greets it, and only then sends. Says whether there may be more to carry.
     */
    bool pass(string company, string pair)
    {
        auto mine = rows("pair=?2 AND company=?3", pair, company);
        if (!mine.length) return false;
        const row = mine[0];
        auto side = view(mine[0]);
        if (row.peerServer == server)
        {
            if (row.state != "active") return false;
            auto theirs = rows("pair=?2 AND company=?3 AND state='active'", pair, row.peerCompany);
            // Each holds the key the other issued, or they are not the two that agreed.
            if (!theirs.length || row.ours.isNull || row.theirs.isNull || theirs[0].ours.isNull || theirs[0].theirs.isNull
                || !same(theirs[0].ours.get, row.theirs.get) || !same(theirs[0].theirs.get, row.ours.get)) return false;
            auto sent = waiting(side);
            auto answer = Json.emptyObject;
            took(view(theirs[0]), asJson(sent), answer);
            settle(side, answer);
            return sent.length == BATCH;
        }
        const ending = row.state == "ended" && !row.told;
        if (row.address.isNull || wire is null || row.ours.isNull || row.theirs.isNull || (row.state != "active" && row.state != "unconfirmed" && !ending)) return false;
        // Until this has gone through it counts as not having, so that one that stops half-way is not hurried. Nothing is called wrong before it is.
        auto last = row.id in next;
        next[row.id] = Next(clock() + AFTER_FAILURE, true, last is null ? null : last.trouble);

        // Greet: nothing of the company's goes to a server that has not just shown it holds the key.
        const word = secret();
        auto hello = Json(["pair": Json(pair), "word": Json(word)]);
        if (ending) hello["ended"] = true;
        Answer welcome;
        if (!ask(row, "hello", hello.toString, "welcome", word, welcome)) return false;
        Json greeting;
        try greeting = parseJsonString(welcome.body);
        catch (Exception) return false;
        if (ending || greeting.yes("ended"))
        {
            db.execute("UPDATE pairs SET state='ended', ours=NULL, theirs=NULL, told=1, ended_at=COALESCE(ended_at,?), ended_by=COALESCE(ended_by,'the other company') WHERE id=?",
                clock().timestamp, row.id);
            owed.remove(row.id);
            next.remove(row.id);
            return false;
        }
        if (greeting.yes("unconfirmed"))
        {
            // The manager who invited has still to confirm. Until then nothing is sent, and the other server is asked now and again.
            next[row.id] = Next(clock() + AFTER_FAILURE, true);
            return false;
        }
        const theirWord = greeting.str("word");
        if (!isSecret(theirWord)) return false;
        // Greeted as a pair in use, it has been confirmed.
        if (row.state == "unconfirmed") db.execute("UPDATE pairs SET state='active', accepted_at=? WHERE id=? AND state='unconfirmed'", clock().timestamp, row.id);
        // Ended here while the other was being greeted, it is sent nothing.
        auto current = rows("id=?2 AND state='active'", row.id);
        if (!current.length) return false;
        side = view(current[0]);

        auto sent = waiting(side);
        auto debts = row.id in owed;
        auto carried = Json(["pair": Json(pair), "word": Json(theirWord), "commands": asJson(sent)]);
        Json[] applied, turned;
        if (debts !is null)
        {
            foreach (id; debts.taken) applied ~= Json(id);
            foreach (r; debts.refused) turned ~= Json(["id": Json(r[0]), "why": Json(r[1])]);
        }
        carried["taken"] = Json(applied);
        carried["refused"] = Json(turned);
        Answer back;
        if (!ask(row, "exchange", carried.toString, "answer", theirWord, back)) return false;
        Json said;
        try said = parseJsonString(back.body);
        catch (Exception) return false;
        if (said.type != Json.Type.object) return false;
        owed.remove(row.id);
        next[row.id] = Next(clock() + POLL);
        settle(side, said);
        if (!rows("id=?2 AND state='active'", row.id).length) return false;
        // What the other side neither took nor refused goes again, but not before the next time it would be asked anyway.
        auto left = waiting(side);
        const stuck = sent.any!(c => left.any!(w => w.id == c.id));
        if (stuck) next[row.id] = Next(clock() + POLL, true);
        auto arrived = Json.emptyObject;
        took(side, said["commands"], arrived);
        Owed debt;
        foreach (id; arrived["taken"]) debt.taken ~= id.get!string;
        foreach (r; arrived["refused"]) debt.refused ~= [r.str("id"), r.str("why")];
        const more = debt.taken.length || debt.refused.length;
        if (more) owed[row.id] = debt;
        return !stuck && (more || sent.length == BATCH);
    }

    // Ask the other server one thing, signed, and take only an answer signed in turn.
    private bool ask(const Row row, string what, string body, string answerKind, string word, out Answer answer)
    {
        try answer = wire.send(Ask("POST", row.address.get ~ "/api/peer/" ~ what, ["Content-Type": "application/json", PAIR: row.pair, PROOF: proofOf(row.theirs.get, what, body)], body));
        catch (Exception)
        {
            next[row.id] = Next(clock() + AFTER_FAILURE, true, "The other server does not answer.");
            return false;
        }
        if (answer.status == 200 && same(answer.header(PROOF.toLower), proofOf(row.ours.get, answerKind, word, answer.body))) return true;
        next[row.id] = Next(clock() + AFTER_FAILURE, true,
            "The server at that address does not answer for this pair. If the other server was moved or copied, end this pair and make a new one.");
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

        Answer send(Ask ask)
        {
            import std.string : indexOf;

            import headcount.forge : ForgeError;

            asked ~= ask;
            const cut = ask.url.indexOf("/api/peer/");
            const what = ask.url[cut + "/api/peer/".length .. $];
            if (down) throw new ForgeError("nothing is listening");
            if (instead !is null) return instead(ask);
            auto there = ask.url[0 .. cut] in at;
            if (there is null) throw new ForgeError("nothing is listening");
            const said = (*there).answer(what, ask.body, ask.headers.get(PROOF, null));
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

    // What a company has for the others it is paired with, by the names it calls them, and what it got from them.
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
}

unittest
{
    import std.algorithm : all, count, endsWith, startsWith;
    import std.conv : to;
    import std.datetime.date : DateTime;
    import std.exception : collectExceptionMsg;
    import std.file : copy, exists, remove, tempDir;
    import std.path : buildPath;
    import std.process : thisProcessID;

    const base = buildPath(tempDir, "headcount-pairs-test-" ~ thisProcessID.to!string);
    string[] files;
    Pairs[] opened;
    scope (exit)
    {
        foreach (one; opened) one.close();
        foreach (f; files)
            if (f.exists) remove(f);
    }
    auto now = SysTime(DateTime(2026, 12, 29, 10, 0, 0), UTC());
    auto line = new Line;
    Party[string] companies; // every company of every test server

    Party company(string server, string uid, string id, string title)
    {
        auto made = Party(server, uid, id, title);
        companies[server ~ "/" ~ uid] = made;
        return made;
    }

    Pairs open(string server, string address, string file = null)
    {
        if (file is null) file = base ~ "-" ~ server ~ ".db";
        if (!files.canFind(file))
        {
            files ~= file;
            if (file.exists) remove(file);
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
        if (address.length) line.at[address] = made;
        return made;
    }

    // ── two companies of one server ──
    auto s = open("S", null);
    const a = company("S", "uid-a", "alpha", "Alpha"), b = company("S", "uid-b", "beta", "Beta"), c = company("S", "uid-c", "gamma", "Gamma");
    auto boxA = new Box, boxB = new Box, boxC = new Box;
    s.use(a.company, "chat", boxA);
    s.use(b.company, "chat", boxB);
    s.use(c.company, "chat", boxC);

    // Nothing passes between companies of one server until both have agreed, and an invitation alone is no agreement.
    boxA.send("beta", "a1", "hello");
    s.turn(a.company);
    assert(!boxB.got.length && !s.list(a.company).length);
    assert(collectExceptionMsg(s.invite(a.company, "ada", Party(null, "uid-x"), null, null)) == "This server has no such company.");
    assert(collectExceptionMsg(s.invite("uid-x", "ada", Party(null, b.company), null, null)) == "This server has no such company.");
    assert(collectExceptionMsg(s.invite(a.company, "ada", Party(null, a.company), null, null)) == "A company cannot be paired with itself.");
    assert(collectExceptionMsg(s.invite(a.company, "ada", Party(null, b.company), null, ["chat", "move"])) == "A pair can be made for: chat.");
    const invited = s.invite(a.company, "ada", Party(null, b.company), null, null);
    assert(s.list(a.company).length == 1 && s.list(a.company)[0].state == "invited" && s.list(a.company)[0].name == "beta"
        && s.list(a.company)[0].peer == Party("S", "uid-b", "beta", "Beta") && !s.list(b.company).length);
    s.turn(a.company);
    s.turn(b.company);
    assert(!boxB.got.length && boxA.left("beta") == 1);

    // Whoever manages the company it is for can see what it says first: of a company on this server, what the server knows of it. Nothing changes by that.
    const seen = s.read(b.company, invited.text);
    assert(seen.local && seen.pair == invited.pair && seen.from == Party("S", "uid-a", "alpha", "Alpha") && !seen.address.length && seen.until == invited.until && seen.operations == ["chat"]);
    assert(collectExceptionMsg(s.read(c.company, invited.text)) == "This invitation is for another company." && collectExceptionMsg(s.read(b.company, "hc_pair_x")) == "That is not an invitation to pair."
        && s.list(a.company)[0].state == "invited" && !s.list(b.company).length);

    // An invitation is for the company it names: handed to another, it is of no use to whoever manages that one.
    assert(collectExceptionMsg(s.accept(c.company, "carol", invited.text, null)) == "This invitation is for another company.");
    assert(!s.list(c.company).length && s.list(a.company)[0].state == "invited");
    assert(collectExceptionMsg(s.accept(b.company, "bob", "hc_pair_nonsense", null)) == "That is not an invitation to pair.");
    assert(collectExceptionMsg(s.accept(b.company, "bob", invited.text, "beta")) == "The pair needs a name that is not your own company's ID.");

    // Accepted by whoever manages the company it names, each holds a key the other issued, and the invitation is spent.
    const pb = s.accept(b.company, "bob", invited.text, null);
    assert(pb.state == "active" && pb.name == "alpha" && pb.local && !pb.dials && pb.pair == invited.pair && pb.operations == ["chat"]);
    assert(s.list(a.company)[0].state == "active" && !s.list(a.company)[0].accepted_at.isNull);
    auto keys = s.rows("pair=?2", invited.pair);
    assert(keys.length == 2 && keys[0].ours.get == keys[1].theirs.get && keys[1].ours.get == keys[0].theirs.get && keys[0].ours.get != keys[0].theirs.get
        && keys[0].secret.isNull && keys[1].secret.isNull);
    // Asked again, it is the same pair still.
    assert(s.accept(b.company, "bob", invited.text, null).pair == invited.pair && s.rows("company=?2", b.company).length == 1);

    // Now what waited goes, each way, once.
    s.turn(a.company);
    assert(boxB.got == ["alpha a1 hello"] && boxA.done == ["a1"] && !boxA.left("beta"));
    boxB.send("alpha", "b1", "hello back");
    s.turn(b.company);
    s.turn(b.company);
    assert(boxA.got == ["beta b1 hello back"] && boxB.done == ["b1"]);
    assert(s.named(a.company, "Beta").get.pair == invited.pair && s.named(a.company, "gamma").isNull && s.named(c.company, "alpha").isNull);
    // A third company of the server is no party to it.
    boxC.send("alpha", "c1", "let me in");
    boxC.send("beta", "c2", "me too");
    s.turn(c.company);
    assert(boxA.got.length == 1 && boxB.got.length == 1 && collectExceptionMsg(s.end(c.company, invited.pair, "carol")) == "No such pair.");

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
    // A command is allowed only what the pair was made for.
    auto verdict = Json.emptyObject;
    s.took(s.view(s.rows("pair=?2 AND company=?3", invited.pair, b.company)[0]), parseJsonString(`[{"id":"m1","operation":"move","payload":{"text":"x"}}]`), verdict);
    assert(verdict["taken"].length == 0 && verdict["refused"][0]["why"] == "This pair does not allow that.");

    // Either may end it. Nothing passes from then on, either way; what waited stays where it was; the keys are gone.
    assert(s.end(b.company, invited.pair, "bob").state == "ended");
    auto over = s.rows("pair=?2", invited.pair);
    assert(over.length == 2 && over[0].state == "ended" && over[1].state == "ended" && over[0].ours.isNull && over[0].theirs.isNull && over[1].ours.isNull && over[1].theirs.isNull);
    boxA.send("beta", "a5", "still there?");
    boxB.send("alpha", "b2", "are you?");
    s.turn(a.company);
    s.turn(b.company);
    assert(boxA.left("beta") == 1 && boxB.left("alpha") == 1 && boxA.got.length == 1);
    assert(collectExceptionMsg(s.accept(b.company, "bob", invited.text, null)) == OVER);

    // Paired anew they are a new pair with new keys: the old one stays over, and what waited goes now.
    const again = s.invite(b.company, "bob", Party("S", a.company), "alpha", null);
    const pa = s.accept(a.company, "ada", again.text, "beta");
    assert(pa.pair != invited.pair && pa.state == "active" && s.rows("pair=?2 AND state='ended' AND ours IS NULL", invited.pair).length == 2);
    s.turn(a.company);
    assert(boxB.got[$ - 1] == "alpha a5 still there?");

    // An invitation lasts a quarter of an hour, and a newer one for the same company takes its place.
    const stale = s.invite(c.company, "carol", Party(null, a.company), null, null);
    now += 16.minutes;
    assert(collectExceptionMsg(s.accept(a.company, "ada", stale.text, "gamma")) == OVER);
    const older = s.invite(c.company, "carol", Party(null, a.company), null, null), newer = s.invite(c.company, "carol", Party(null, a.company), null, null);
    assert(collectExceptionMsg(s.accept(a.company, "ada", older.text, "gamma")) == OVER);
    assert(s.accept(a.company, "ada", newer.text, "gamma").state == "active");
    assert(collectExceptionMsg(s.invite(a.company, "ada", Party(null, c.company), "g2", null)) == "These two companies are already paired, as gamma. End that pair first.");
    assert(collectExceptionMsg(s.invite(c.company, "carol", Party(null, b.company), "alpha", null)) == "Another of your pairs is called alpha. Give this one a name of its own.");

    // ── two servers ──
    // Linux can be reached and invites. The PC reaches out: it accepts, and from then on does all the asking.
    auto linux = open("L", "https://linux.example");
    auto pc = open("P", null);
    const lc = company("L", "uid-l", "headcount", "Headcount"), pcc = company("P", "uid-p", "headcount", "Headcount"), q = company("P", "uid-q", "other", "Other");
    auto boxL = new Box, boxP = new Box, boxQ = new Box;
    linux.use(lc.company, "chat", boxL);
    pc.use(pcc.company, "chat", boxP);
    pc.use(q.company, "chat", boxQ);
    assert(collectExceptionMsg(pc.invite(pcc.company, "manu", Party("L", "uid-l"), "linux", null)) == "This server has no address another server could reach it at.");
    assert(collectExceptionMsg(linux.invite(lc.company, "manu", Party("P", "uid-p"), null, null)).startsWith("Give the pair a name"));
    const offer = linux.invite(lc.company, "manu", Party("P", "uid-p"), "pc", null);

    // The wrong company, on the right server or on another, is told so by its own server, which asks nothing of Linux.
    assert(collectExceptionMsg(pc.accept(q.company, "quinn", offer.text, "linux")) == "This invitation is for another company.");
    auto elsewhere = open("X", null);
    const xc = company("X", "uid-p", "headcount", "Headcount");
    assert(collectExceptionMsg(elsewhere.accept(xc.company, "eve", offer.text, "linux")) == "This invitation is for another company.");
    assert(collectExceptionMsg(pc.accept(pcc.company, "manu", offer.text, null)) == "The pair needs a name that is not your own company's ID.");
    // Its manager can see what the invitation claims before taking it up: who invites, and where the PC would connect. Reading it asks nothing of Linux either.
    const claimed = pc.read(pcc.company, offer.text);
    assert(!claimed.local && claimed.pair == offer.pair && claimed.from == Party("L", "uid-l", "headcount", "Headcount") && claimed.address == "https://linux.example"
        && claimed.until == offer.until && claimed.operations == ["chat"] && collectExceptionMsg(pc.read(q.company, offer.text)) == "This invitation is for another company.");
    assert(!line.asked.length && !pc.list(q.company).length && !pc.list(pcc.company).length);

    // A server that has the invitation and says it is another company is refused, in the words every refusal gets.
    Answer forged(string what, string body, string key)
    {
        return line.send(Ask("POST", "https://linux.example/api/peer/" ~ what, [PROOF: proofOf(key, what, body)], body));
    }

    string claim(string server, string key)
    {
        return Json(["pair": Json(offer.pair), "server": Json(server), "company": Json("uid-p"), "id": Json("headcount"), "title": Json("Headcount"), "key": Json(key)]).toString;
    }

    const offered = linux.rows("pair=?2", offer.pair)[0].secret.get;
    const lie = claim("X", secret());
    assert(forged("accept", lie, offered).status == 403 && forged("accept", lie, offered).body == PAIR_REFUSED);
    // Without what the invitation holds there is nothing to say at all.
    assert(forged("accept", claim("P", secret()), secret()).status == 403 && forged("nonsense", lie, offered).body == PAIR_REFUSED);
    assert(linux.list(lc.company)[0].state == "invited" && linux.rows("pair=?2", offer.pair)[0].ours.isNull);

    // The answer to an acceptance is lost on its way back. Linux has agreed, the PC does not know it yet, and nothing passes.
    line.asked = null;
    line.lose = "accept";
    assert(collectExceptionMsg(pc.accept(pcc.company, "manu", offer.text, "linux")) == "The other server did not confirm. Nothing passes yet: try the same invitation again.");
    assert(linux.list(lc.company)[0].state == "accepted" && pc.list(pcc.company)[0].state == "accepting");
    boxP.send("linux", "p1", "PRIVATE one");
    boxL.send("pc", "l1", "PRIVATE two");
    pc.turn(pcc.company);
    linux.turn(lc.company);
    assert(line.asked.length == 1 && !boxL.got.length && !boxP.got.length);
    // Somebody else who has got hold of the invitation by now gets nothing for it: it was taken up with a key they do not hold.
    assert(forged("accept", claim("P", secret()), offered).status == 403);
    // Tried again, even late, the same invitation finishes the same pair: one on each side, with the keys first made.
    const before = linux.rows("pair=?2", offer.pair)[0];
    now += 20.minutes;
    const joined = pc.accept(pcc.company, "manu", offer.text, "linux");
    auto sideL = linux.rows("pair=?2", offer.pair), sideP = pc.rows("pair=?2", offer.pair);
    assert(joined.state == "unconfirmed" && joined.code.length == 14 && joined.dials && !joined.local && joined.name == "linux" && joined.peer == Party("L", "uid-l", "headcount", "Headcount"));
    // The side that connects says where to; the side that invited was told no address, and vouches for none.
    assert(joined.address == "https://linux.example" && !linux.list(lc.company)[0].dials && !linux.list(lc.company)[0].address.length);
    assert(sideL.length == 1 && sideP.length == 1 && linux.rows("company=?2", lc.company).length == 1 && pc.rows("company=?2", pcc.company).length == 1);
    assert(sideL[0].ours.get == before.ours.get && sideL[0].theirs.get == before.theirs.get && sideL[0].ours.get == sideP[0].theirs.get
        && sideL[0].theirs.get == sideP[0].ours.get && sideL[0].ours.get != sideL[0].theirs.get && sideP[0].secret.isNull);
    assert(pc.accept(pcc.company, "manu", offer.text, "linux").pair == offer.pair && linux.list(lc.company)[0].peer == Party("P", "uid-p", "headcount", "Headcount"));

    // Taken up, it is not yet in use. The PC asks and is told to wait, and nothing of either company goes anywhere.
    line.asked = null;
    pc.turn(pcc.company);
    linux.turn(lc.company);
    assert(line.asked.length == 1 && line.asked[0].url.endsWith("/api/peer/hello") && !boxL.got.length && !boxP.got.length
        && pc.list(pcc.company)[0].state == "unconfirmed" && linux.list(lc.company)[0].state == "accepted" && !linux.list(lc.company)[0].code.length);
    // Linux's manager confirms it by the code the PC's manager was shown, and by no other. The PC cannot confirm it for itself.
    assert(collectExceptionMsg(linux.confirm(lc.company, offer.pair, "AAAA-AAAA-AAAA", "manu")) == WRONG_CODE);
    assert(collectExceptionMsg(pc.confirm(pcc.company, offer.pair, joined.code, "manu")) == "No acceptance of that pair waits to be confirmed here.");
    assert(linux.confirm(lc.company, offer.pair, " " ~ joined.code.toLower ~ " ", "manu").state == "active" && linux.list(lc.company)[0].accepted_at.get == now.timestamp);
    now += 11.seconds;

    // The PC asks, Linux answers, and commands go both ways over that: each is taken once.
    line.asked = null;
    pc.turn(pcc.company);
    assert(boxL.got == ["pc p1 PRIVATE one"] && boxP.got == ["linux l1 PRIVATE two"] && boxP.done == ["p1"] && boxL.done == ["l1"]);
    assert(line.asked.length == 4 && line.asked.all!(x => x.url.startsWith("https://linux.example/api/peer/")));
    // Once greeted, the invitation is of no further use to anybody.
    assert(linux.rows("pair=?2", offer.pair)[0].secret.isNull && forged("accept", claim("P", sideP[0].ours.get), offered).status == 403);
    // Linux never asks: it waits to be asked, and is asked every little while.
    linux.wire = null;
    boxL.send("pc", "l2", "PRIVATE three");
    linux.turn(lc.company);
    line.asked = null;
    pc.turn(pcc.company);
    assert(!line.asked.length && !boxP.got.canFind("linux l2 PRIVATE three"));
    now += 4.seconds;
    pc.turn(pcc.company);
    assert(boxP.got[$ - 1] == "linux l2 PRIVATE three" && boxL.done[$ - 1] == "l2");
    // Another company of the PC's server has no part in the pair.
    boxQ.send("linux", "q1", "PRIVATE q");
    line.asked = null;
    pc.turn(q.company);
    assert(!line.asked.length && boxQ.left("linux") == 1 && collectExceptionMsg(pc.end(q.company, offer.pair, "quinn")) == "No such pair.");

    // Linux is away. What waits on the PC keeps waiting, and is asked about again only after a while.
    line.down = true;
    boxP.send("linux", "p2", "PRIVATE four");
    pc.turn(pcc.company);
    pc.turn(pcc.company);
    assert(line.asked.length == 1 && boxP.left("linux") == 1 && pc.list(pcc.company)[0].trouble == "The other server does not answer.");
    line.down = false;
    pc.turn(pcc.company);
    assert(line.asked.length == 1);
    now += 11.seconds;
    pc.turn(pcc.company);
    assert(boxL.got[$ - 1] == "pc p2 PRIVATE four" && !boxP.left("linux") && !pc.list(pcc.company)[0].trouble.length);

    // An answer is lost after Linux took what was sent. The PC sends it again, and Linux has it once.
    boxP.send("linux", "p3", "PRIVATE five");
    line.lose = "exchange";
    pc.turn(pcc.company);
    assert(boxL.got[$ - 1] == "pc p3 PRIVATE five" && boxP.left("linux") == 1);
    now += 11.seconds;
    pc.turn(pcc.company);
    assert(boxL.got.count("pc p3 PRIVATE five") == 1 && boxP.done[$ - 1] == "p3" && !boxP.left("linux"));

    // Both servers start again: the pair is as it was, and nothing more is needed to use it.
    linux.close();
    pc.close();
    linux = open("L", "https://linux.example");
    pc = open("P", null);
    linux.use(lc.company, "chat", boxL);
    pc.use(pcc.company, "chat", boxP);
    pc.use(q.company, "chat", boxQ);
    boxP.send("linux", "p4", "PRIVATE six");
    pc.turn(pcc.company);
    assert(boxL.got[$ - 1] == "pc p4 PRIVATE six" && boxP.done[$ - 1] == "p4");

    // What Linux takes from a server is decided by the key it issued for this pair, shown afresh each time.
    const kl = linux.rows("pair=?2", offer.pair)[0];
    string hello()
    {
        return Json(["pair": Json(offer.pair), "word": Json(secret())]).toString;
    }

    boxL.send("pc", "l3", "PRIVATE seven");
    // The key of the other direction is not it, nor is any other; and without a greeting nothing is exchanged.
    assert(forged("hello", hello(), kl.theirs.get).body == PAIR_REFUSED && forged("hello", hello(), secret()).status == 403);
    const ungreeted = Json(["pair": Json(offer.pair), "word": Json(secret()), "commands": Json.emptyArray]).toString;
    assert(forged("exchange", ungreeted, kl.ours.get).body == PAIR_REFUSED);
    const greeting = hello();
    assert(!linux.expecting(offer.pair));
    auto welcome = forged("hello", greeting, kl.ours.get);
    assert(linux.expecting(offer.pair) && !linux.expecting("another") && !pc.expecting(offer.pair) && welcome.status == 200 && welcome.header("x-headcount-proof") == proofOf(kl.theirs.get, "welcome", parseJsonString(greeting)["word"].get!string, welcome.body));
    // A command of a kind the pair was not made for is refused; and a greeting is good for one exchange.
    const carried = Json(["pair": Json(offer.pair), "word": parseJsonString(welcome.body)["word"],
        "commands": parseJsonString(`[{"id":"m1","operation":"move","payload":{"text":"x"}}]`)]).toString;
    auto first = forged("exchange", carried, kl.ours.get);
    auto told = parseJsonString(first.body);
    assert(first.status == 200 && told["taken"].length == 0 && told["refused"][0]["id"] == "m1" && told["refused"][0]["why"] == "This pair does not allow that."
        && told["commands"][0]["id"] == "l3" && first.header("x-headcount-proof").length == 64);
    assert(forged("exchange", carried, kl.ours.get).body == PAIR_REFUSED && !boxL.got.canFind("pc m1 x") && !linux.expecting(offer.pair));
    assert(line.asked[$ - 1].headers[PROOF].length == 64 && pc.rows("pair=?2", offer.pair)[0].ours.get.length == 43);

    // Another server stands where Linux stood. It is greeted, cannot answer for the key, and is sent nothing of the company's.
    auto impostor = open("Z", null);
    line.at["https://linux.example"] = impostor;
    boxP.send("linux", "p5", "PRIVATE eight");
    now += 11.seconds;
    line.asked = null;
    pc.turn(pcc.company);
    assert(line.asked.length == 1 && line.asked[0].url.endsWith("/api/peer/hello") && !line.asked[0].body.canFind("PRIVATE") && boxP.left("linux") == 1);
    assert(pc.list(pcc.company)[0].trouble.startsWith("The server at that address does not answer for this pair."));
    // One that answers as if all were well fares no better, whatever it says.
    line.instead = (Ask ask) => Answer(200, ["x-headcount-proof": proofOf(secret(), "welcome", "x", "y")], Json(["word": Json(secret())]).toString);
    now += 11.seconds;
    line.asked = null;
    pc.turn(pcc.company);
    assert(line.asked.length == 1 && !line.asked[0].body.canFind("PRIVATE") && boxP.left("linux") == 1);
    line.instead = null;

    // A copy of Linux's store, opened by the server the copy turned out to be, holds no pair at all, and is as much a stranger.
    linux.close();
    const copied = base ~ "-L-copy.db";
    files ~= copied;
    copy(base ~ "-L.db", copied);
    version (Posix)
    {
        import std.conv : octal;
        import std.file : setAttributes;

        setAttributes(copied, octal!600);
    }
    auto clone = open("L2", null, copied);
    assert(clone.db.execute("SELECT count(*) FROM pairs").oneValue!long == 0 && !clone.list(lc.company).length);
    line.at["https://linux.example"] = clone;
    now += 11.seconds;
    line.asked = null;
    pc.turn(pcc.company);
    assert(line.asked.length == 1 && !line.asked[0].body.canFind("PRIVATE") && boxP.left("linux") == 1);
    // The original has lost nothing by it, and takes up where it left off.
    linux = open("L", "https://linux.example");
    linux.use(lc.company, "chat", boxL);
    assert(linux.list(lc.company)[0].state == "active");
    now += 11.seconds;
    pc.turn(pcc.company);
    assert(boxL.got[$ - 1] == "pc p5 PRIVATE eight" && boxP.got.canFind("linux l3 PRIVATE seven") && !boxP.left("linux") && !boxL.left("pc"));

    // Linux ends the pair. It takes nothing more, and the PC learns of it the next time it asks: then the keys are gone on both sides.
    assert(linux.end(lc.company, offer.pair, "manu").state == "ended");
    boxP.send("linux", "p7", "PRIVATE ten");
    now += 11.seconds;
    line.asked = null;
    pc.turn(pcc.company);
    assert(pc.list(pcc.company)[0].state == "ended" && line.asked.length == 1 && !line.asked[0].body.canFind("PRIVATE") && boxP.left("linux") == 1);
    const goneP = pc.rows("pair=?2", offer.pair)[0], goneL = linux.rows("pair=?2", offer.pair)[0];
    assert(goneP.ours.isNull && goneP.theirs.isNull && goneL.ours.isNull && goneL.theirs.isNull);
    assert(forged("hello", hello(), kl.ours.get).body == PAIR_REFUSED);
    line.asked = null;
    now += 11.seconds;
    pc.turn(pcc.company);
    assert(!line.asked.length);

    // Paired anew, with new keys: the old pair stays over. Then the PC ends it while Linux is away, and says so once Linux is back.
    const offer2 = linux.invite(lc.company, "manu", Party("P", "uid-p"), "pc", null);
    const second = pc.accept(pcc.company, "manu", offer2.text, "linux");
    assert(second.state == "unconfirmed" && linux.confirm(lc.company, offer2.pair, second.code, "manu").state == "active");
    pc.turn(pcc.company);
    const fresh = linux.rows("pair=?2", offer2.pair)[0];
    assert(boxL.got[$ - 1] == "pc p7 PRIVATE ten" && linux.rows("pair=?2", offer.pair)[0].state == "ended" && fresh.ours.get != kl.ours.get && fresh.theirs.get != kl.theirs.get);
    line.down = true;
    assert(pc.end(pcc.company, offer2.pair, "manu").state == "ended");
    assert(linux.list(lc.company)[$ - 1].state == "active");
    boxL.send("pc", "l4", "PRIVATE eleven");
    boxP.send("linux", "p8", "PRIVATE twelve");
    line.down = false;
    now += 11.seconds;
    line.asked = null;
    pc.turn(pcc.company);
    assert(linux.list(lc.company)[$ - 1].state == "ended" && line.asked.length == 1 && !line.asked[0].body.canFind("PRIVATE"));
    assert(!boxP.got.canFind("linux l4 PRIVATE eleven") && !boxL.got.canFind("pc p8 PRIVATE twelve") && linux.rows("pair=?2", offer2.pair)[0].ours.isNull);
    line.asked = null;
    now += 11.seconds;
    pc.turn(pcc.company);
    assert(!line.asked.length && pc.rows("pair=?2", offer2.pair)[0].told && pc.rows("pair=?2", offer2.pair)[0].ours.isNull);

    // An acceptance that never reached Linux is left half made. A newer invitation takes its place: one pair, and no key of the old.
    const offer3 = linux.invite(lc.company, "manu", Party("P", "uid-p"), "pc", null);
    line.down = true;
    assert(collectExceptionMsg(pc.accept(pcc.company, "manu", offer3.text, "linux")).startsWith("The other server did not confirm."));
    line.down = false;
    const offer4 = linux.invite(lc.company, "manu", Party("P", "uid-p"), "pc", null);
    assert(pc.rows("pair=?2", offer3.pair)[0].state == "accepting" && collectExceptionMsg(pc.accept(pcc.company, "manu", offer3.text, "linux")).startsWith("The other server refused."));
    const fourth = pc.accept(pcc.company, "manu", offer4.text, "linux");
    assert(fourth.state == "unconfirmed" && linux.confirm(lc.company, offer4.pair, fourth.code, "manu").state == "active");
    const half = pc.rows("pair=?2", offer3.pair)[0];
    assert(half.state == "ended" && half.ours.isNull && half.secret.isNull && pc.rows("company=?2 AND state<>'ended'", pcc.company).length == 1
        && linux.rows("company=?2 AND state<>'ended'", lc.company).length == 1 && linux.rows("pair=?2", offer4.pair)[0].state == "active");
    assert(collectExceptionMsg(pc.accept(pcc.company, "manu", offer3.text, "linux")) == OVER);

    // What Linux can neither take nor refuse just now is offered again the next time it is asked, and not in a hurry.
    boxL.broken = true;
    boxP.send("linux", "p9", "PRIVATE thirteen");
    line.asked = null;
    pc.turn(pcc.company);
    pc.turn(pcc.company);
    assert(line.asked.length == 2 && boxP.left("linux") == 2 && boxP.got[$ - 1] == "linux l4 PRIVATE eleven" && !boxL.got.canFind("pc p9 PRIVATE thirteen"));
    boxL.broken = false;
    now += 4.seconds;
    pc.turn(pcc.company);
    assert(boxL.got[$ - 1] == "pc p9 PRIVATE thirteen" && boxL.got.canFind("pc p8 PRIVATE twelve") && boxL.done[$ - 1] == "l4" && !boxP.left("linux"));

    // The PC ends a pair and Linux cannot be told. The PC keeps trying for a week, and then drops the keys it kept to say so with.
    line.down = true;
    assert(pc.end(pcc.company, offer4.pair, "manu").state == "ended");
    now += 11.seconds;
    line.asked = null;
    pc.turn(pcc.company);
    assert(line.asked.length == 1 && !pc.rows("pair=?2", offer4.pair)[0].told && !pc.rows("pair=?2", offer4.pair)[0].ours.isNull);
    now += 8.days;
    line.asked = null;
    pc.turn(pcc.company);
    pc.turn(pcc.company);
    assert(!line.asked.length && pc.rows("pair=?2", offer4.pair)[0].told && pc.rows("pair=?2", offer4.pair)[0].ours.isNull && pc.rows("pair=?2", offer4.pair)[0].theirs.isNull);
    line.down = false;

    // ── an invitation in the wrong hands ──
    // Some other server gets hold of an invitation and takes it up first, saying it is the company that was invited.
    // It is given a key, as that company would be, and nothing for it: the pair waits for a confirmation it cannot give.
    assert(linux.end(lc.company, offer4.pair, "manu").state == "ended");
    const offer5 = linux.invite(lc.company, "manu", Party("P", "uid-p"), "pc", null);
    const stolen = linux.rows("pair=?2", offer5.pair)[0].secret.get, thiefs = secret();
    auto got = forged("accept", Json(["pair": Json(offer5.pair), "server": Json("P"), "company": Json("uid-p"), "id": Json("headcount"), "title": Json("Headcount"),
        "key": Json(thiefs)]).toString, stolen);
    assert(got.status == 200);
    const issued = parseJsonString(got.body)["key"].get!string;
    assert(linux.list(lc.company)[$ - 1].state == "accepted" && linux.list(lc.company)[$ - 1].accepted_at.isNull);
    boxL.send("pc", "l9", "PRIVATE fourteen");
    linux.turn(lc.company);
    string hello5() => Json(["pair": Json(offer5.pair), "word": Json(secret())]).toString;
    auto put = forged("hello", hello5(), issued);
    assert(put.status == 200 && parseJsonString(put.body)["unconfirmed"].get!bool && put.body.length < 32 && !linux.expecting(offer5.pair));
    assert(forged("exchange", Json(["pair": Json(offer5.pair), "word": Json(secret()), "commands": Json.emptyArray]).toString, issued).body == PAIR_REFUSED);
    assert(boxL.left("pc") == 1 && linux.named(lc.company, "pc").isNull);
    // The company that was invited is refused, so its manager has no code to tell; and the one the thief can work out is entered by nobody.
    assert(collectExceptionMsg(pc.accept(pcc.company, "manu", offer5.text, "linux")).startsWith("The other server refused."));
    assert(collectExceptionMsg(linux.confirm(lc.company, offer5.pair, "AAAA-BBBB-CCCC", "manu")) == WRONG_CODE && linux.list(lc.company)[$ - 1].state == "accepted");
    // A new invitation ends what the thief took. The company invited takes that one up, its manager tells the code, and then they are a pair.
    const offer6 = linux.invite(lc.company, "manu", Party("P", "uid-p"), "pc", null);
    assert(parseJsonString(forged("hello", hello5(), issued).body)["ended"].get!bool && forged("hello", hello5(), issued).body == PAIR_REFUSED);
    const meant = pc.accept(pcc.company, "manu", offer6.text, "linux");
    assert(meant.state == "unconfirmed" && meant.code.length == 14 && meant.code != codeOf(issued, thiefs, offer5.pair));
    line.asked = null;
    pc.turn(pcc.company);
    assert(line.asked.length == 1 && !line.asked[0].body.canFind("PRIVATE") && boxL.left("pc") == 1 && !boxP.got.canFind("linux l9 PRIVATE fourteen"));
    assert(linux.confirm(lc.company, offer6.pair, meant.code, "manu").state == "active");
    now += 11.seconds;
    pc.turn(pcc.company);
    const settled = pc.list(pcc.company)[$ - 1];
    assert(settled.state == "active" && !settled.code.length && boxP.got[$ - 1] == "linux l9 PRIVATE fourteen" && !boxL.left("pc"));

    // An acceptance that nobody confirms within the hour is over, whatever is entered after that.
    assert(linux.end(lc.company, offer6.pair, "manu").state == "ended");
    now += 11.seconds;
    pc.turn(pcc.company);
    const offer7 = linux.invite(lc.company, "manu", Party("P", "uid-p"), "pc", null);
    const late = pc.accept(pcc.company, "manu", offer7.text, "linux");
    now += 61.minutes;
    assert(collectExceptionMsg(linux.confirm(lc.company, offer7.pair, late.code, "manu")) == LAPSED && linux.list(lc.company)[$ - 1].state == "ended");
    pc.turn(pcc.company);
    assert(pc.list(pcc.company)[$ - 1].state == "ended" && pc.rows("pair=?2", offer7.pair)[0].ours.isNull && linux.rows("pair=?2", offer7.pair)[0].ours.isNull);

    // A file that is another program's is not taken for a pairs database.
    impostor.close();
    auto other = Database(base ~ "-Z.db");
    other.run("PRAGMA application_id=7");
    other.close();
    assert(collectExceptionMsg(new Pairs(base ~ "-Z.db", "Z")) == "The pairs database path points to a different SQLite application.");
}

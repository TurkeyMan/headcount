/**
 * Who may sign in to this server: users, their passwords, browser and client sessions, access tokens, and
 * which person in each company a user acts as. The server owns this store in its own database file, so a
 * copy of a company's database can create neither a login nor a grant.
 */
module headcount.web.signin;

import core.time : Duration, days, hours, minutes, msecs, seconds;
import std.algorithm : any, canFind, filter, map, max, min, sort, uniq;
import std.array : array;
import std.datetime.systime : Clock, SysTime;
import std.datetime.timezone : UTC;
import std.regex : ctRegex, matchFirst;
import std.string : strip, toLower;
import std.typecons : Nullable;

import d2sqlite3 : Database, ResultRange, Row;
import vibe.data.json : Json, parseJsonString, serializeToJsonString;

import headcount.db : parseTime, timestamp;

enum SESSION_COOKIE = "headcount_session";
enum SESSION_LIFETIME = 12.hours;
private enum CLIENT_SESSION_LIFETIME = 1.hours; // a remembered client renews its session this often
private enum SIGN_IN_WINDOW = 1.minutes;
private enum ENDED_KEPT = 90.days;
private enum STORE_ID = 0x48434155;

/// A refusal with the HTTP status it should be answered with.
class SignInError : Exception
{
    int status;
    long retryAfter; /// seconds, when the caller should wait
    bool toldBefore; /// the caller knows that it should wait, and asks all the same

    this(string msg, int status = 400, long retryAfter = 0, string file = __FILE__, size_t line = __LINE__)
    {
        super(msg, file, line);
        this.status = status;
        this.retryAfter = retryAfter;
    }
}

struct Registration
{
    string username;
    Nullable!string email;
    string display_name, password;
    bool is_server_admin;
}

struct User
{
    long id;
    string username;
    Nullable!string email;
    string display_name;
    bool is_server_admin;
    Nullable!string disabled_at;
}

/// Which person a user acts as in one company.
struct Grant
{
    long user_id;
    string company_id;
    long staff_id;
}

/// How the caller will present its session: a browser cookie, or a token a client program sends itself.
enum SignInMode : string
{
    cookie = "cookie",
    token = "token",
}

struct Credentials
{
    string login, password;
    SignInMode mode;
    bool remember;
}

/// A session just issued. A remembered client also gets a credential to renew it with.
struct Issued
{
    string token, expires_at;
    Nullable!string refresh_token, refresh_expires_at;
}

enum TokenScope : string
{
    read = "read",
    readWrite = "read_write",
}

/// An access token as its owner sees it afterwards: the secret itself is shown once, when it is made.
struct AccessToken
{
    long id;
    string label, prefix;
    TokenScope scope_;
    Nullable!(string[]) company_ids; /// null reaches every company its owner can
    string created_at;
    Nullable!string last_used_at, expires_at, revoked_at;
}

struct NewAccessToken
{
    string label;
    TokenScope scope_;
    Nullable!(string[]) company_ids;
    Nullable!string expires_at;
}

/// A signed-in browser or client of one user.
struct Device
{
    long id;
    string created_at, last_seen_at, expires_at, device;
    bool remembered;
}

/// The ID a server is known by, and whether those signed in to its store were signed out to give it one.
struct Installation
{
    string id;
    bool renewed; /// the store was made for another place: the ID is new, and nobody is signed in any more
    bool late; /// the store was in use before it had an ID: nobody is signed in any more
}

/// Who a request comes from, and by which credential: a session, or an access token.
struct Principal
{
    long id;
    string username, display_name;
    bool is_server_admin; /// never true through an access token
    long session_id; /// 0 through an access token
    long token_id; /// 0 through a session
    TokenScope scope_ = TokenScope.readWrite;
    Nullable!(string[]) company_ids; /// the companies an access token is limited to

    bool interactive() const => session_id != 0;

    /// Names the credential, so a caller can tell whether a later request still uses the same one.
    string credential() const
    {
        import std.conv : to;

        return interactive ? "session:" ~ session_id.to!string : "token:" ~ token_id.to!string;
    }

    bool reaches(string company) const => company_ids.isNull || company_ids.get.canFind(company);
}

private extern (C) int EVP_PBE_scrypt(const(char)* pass, size_t passlen, const(ubyte)* salt, size_t saltlen,
    ulong N, ulong r, ulong p, ulong maxmem, ubyte* key, size_t keylen) nothrow @nogc;

/// The stored form of a password. Deliberately slow: about a tenth of a second and 32 MB.
ubyte[] passwordHash(string password, const ubyte[] salt)
{
    auto key = new ubyte[32];
    if (EVP_PBE_scrypt(password.ptr, password.length, salt.ptr, salt.length, 32_768, 8, 3, 48 * 1024 * 1024, key.ptr, key.length) != 1)
        throw new Exception("Password hashing failed");
    return key;
}

private string secret(string prefix = "")
{
    import std.base64 : Base64URLNoPadding;
    import vibe.crypto.cryptorand : secureRNG;

    ubyte[32] bytes;
    secureRNG.read(bytes[]);
    return prefix ~ Base64URLNoPadding.encode(bytes[]).idup;
}

private string digest(string token)
{
    import std.digest : toHexString, LetterCase;
    import std.digest.sha : sha256Of;

    return sha256Of(token).toHexString!(LetterCase.lower).idup;
}

// Compare without stopping at the first difference, so timing does not show how much matched.
private bool same(const ubyte[] a, const ubyte[] b)
{
    if (a.length != b.length) return false;
    ubyte difference;
    foreach (i; 0 .. a.length) difference |= a[i] ^ b[i];
    return difference == 0;
}

private SysTime clock() => Clock.currTime(UTC());

private bool isSecret(string token, string prefix)
{
    return token.length == prefix.length + 43 && token[0 .. prefix.length] == prefix
        && !token[prefix.length .. $].matchFirst(ctRegex!`^[A-Za-z0-9_-]{43}$`).empty;
}

/// The token an Authorization header shows; null when it shows none.
string bearer(string authorization)
{
    import std.uni : icmp;

    return authorization.length > 7 && !icmp(authorization[0 .. 7], "Bearer ") ? authorization[7 .. $] : null;
}

// Where a caller is, for counting its attempts. Whoever has one IPv6 address has a whole network of them.
private string neighbourhood(string address)
{
    import std.algorithm : canFind;
    import std.digest : toHexString;
    import std.socket : Internet6Address;

    if (!address.canFind(':') || address.canFind('.')) return address;
    try
    {
        const network = new Internet6Address(address, 0).addr;
        return network[0 .. 8].toHexString.idup;
    }
    catch (Exception) return address;
}

/// How long "remember me" keeps a device signed in, from a whole number of days. Zero turns it off.
Duration rememberLifetime(string value = "30")
{
    import std.conv : to;

    if (value.matchFirst(ctRegex!`^\d{1,7}$`).empty || (clock + value.to!long.days).year > 9999)
        throw new Exception("HARNESS_REMEMBER_DAYS must be a nonnegative whole number of days.");
    return value.to!long.days;
}

final class SignIn
{
    private Database db;
    private string file;
    private int checking;
    private SysTime[] attempts;
    private SysTime[][string] failures;
    private Wait[string] waiting; // the addresses that guessed

    // How an address that guessed is held off.
    private static struct Wait
    {
        SysTime until, since;
        int rounds; // how often it has guessed too often; each time it waits for longer
        bool told;
    }

    /// How a password is hashed. A server replaces this to do the slow work off its event loop.
    ubyte[] delegate(string password, const ubyte[] salt) hasher;

    this(string path)
    {
        import std.functional : toDelegate;

        hasher = toDelegate(&passwordHash);
        makePrivate(path);
        file = path;
        db = Database(path);
        scope (failure) db.close();
        db.run("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
        transaction({
            const id = db.execute("PRAGMA application_id").oneValue!long;
            if (id != STORE_ID && (id != 0 || !db.execute("SELECT 1 FROM sqlite_schema LIMIT 1").empty))
                throw new SignInError("The auth database path points to a different SQLite application.");
            if (id == 0) db.run(import("signin.sql"));
            db.run(import("signin-upgrade.sql"));
            if (db.execute("SELECT 1 FROM pragma_table_info('browser_sessions') WHERE name='remembered_until'").empty)
                db.run("ALTER TABLE browser_sessions ADD COLUMN remembered_until TEXT");
            if (db.execute("SELECT 1 FROM pragma_table_info('browser_sessions') WHERE name='replaced_hash'").empty)
                db.run("ALTER TABLE browser_sessions ADD COLUMN replaced_hash TEXT");
            db.run("CREATE INDEX IF NOT EXISTS browser_sessions_replaced ON browser_sessions(replaced_hash) WHERE replaced_hash IS NOT NULL");
            db.run(import("signin-refresh.sql"));
            db.run(import("signin-installation.sql"));
        });
    }

    void close()
    {
        db.close();
    }

    /// Make a file that holds secrets, where there is none, and refuse one that is not a plain file only its owner can read.
    static void makePrivate(string path, string what = "Serve auth database")
    {
        import std.file : exists, getLinkAttributes, attrIsFile;

        version (Posix)
        {
            import core.sys.posix.fcntl : open, O_CREAT, O_EXCL, O_WRONLY;
            import core.sys.posix.unistd : close;
            import std.conv : octal;
            import std.string : toStringz;

            const fd = open(path.toStringz, O_CREAT | O_EXCL | O_WRONLY, octal!600);
            if (fd >= 0) close(fd);
        }
        else if (!path.exists)
        {
            import std.file : write;

            write(path, "");
        }
        const attributes = getLinkAttributes(path);
        bool open_;
        version (Posix)
        {
            import std.conv : octal;

            open_ = (attributes & octal!77) != 0;
        }
        if (!attrIsFile(attributes) || open_) throw new SignInError(what ~ " must be a regular private file (0600 on POSIX).");
    }

    /**
     * The ID this server is known by, to those who sign in to it and to other servers.
     *
     * It is made once, and kept with the place it was made for: the machine, where that can be told, and the file.
     * A store put back where it was is the same server. One found on another machine or in another file is a copy,
     * and a copy is a server of its own: it gets a new ID, and every session, renewal and access token of the
     * original ends in it. Its users and their passwords stay.
     *
     * A store that was in use before it had an ID may have been copied in that time, and nothing in it tells the
     * copy from the original. So neither keeps what it had issued: sessions, renewals and access tokens end in a
     * store the first time it is given an ID, once.
     *
     * A copy that keeps both the machine's ID and the path, as a cloned machine does, cannot be told from its
     * original. Its operator says so: with `anew` the store is made a server of its own whatever its place.
     */
    Installation installation(string machine, bool anew = false)
    {
        import std.uuid : randomUUID;

        auto mark = machine.length ? Nullable!string(digest("headcount on " ~ machine)) : Nullable!string.init;
        const place = placeOf(file);
        return transaction({
            auto kept = db.execute("SELECT server_id,machine,place FROM installation WHERE singleton=1");
            if (kept.empty)
            {
                const id = randomUUID().toString, at = clock.timestamp;
                db.execute("INSERT INTO installation (singleton,server_id,machine,place,made_at) VALUES (1,?,?,?,?)", id, mark, place, at);
                return Installation(id, false, signOut(at, "issued before the server had an ID, when a copy of it could not be told from it"));
            }
            const id = kept.front.peek!string(0), where = kept.front.peek!string(2);
            const on = kept.front.peek!(Nullable!string)(1);
            kept = ResultRange.init;
            // A machine that cannot be told, now or when the ID was made, is not taken for another one.
            if (!anew && where == place && (on.isNull || mark.isNull || on.get == mark.get))
            {
                if (on.isNull && !mark.isNull) db.execute("UPDATE installation SET machine=? WHERE singleton=1", mark);
                return Installation(id);
            }
            const fresh = randomUUID().toString, at = clock.timestamp;
            db.execute("UPDATE installation SET server_id=?, machine=?, place=?, made_at=? WHERE singleton=1", fresh, mark, place, at);
            signOut(at, anew ? "issued before the server was made a new one by its operator" : "issued by the server this one is a copy of");
            return Installation(fresh, true);
        });
    }

    // End every session, with its renewal, and every access token. Says whether there was any.
    private bool signOut(string at, string why)
    {
        db.execute("UPDATE browser_sessions SET revoked_at=? WHERE revoked_at IS NULL", at);
        const sessions = db.changes;
        long[2][] live;
        foreach (row; db.execute("SELECT id,user_id FROM personal_access_tokens WHERE revoked_at IS NULL")) live ~= [row.peek!long(0), row.peek!long(1)];
        foreach (token; live)
        {
            db.execute("UPDATE personal_access_tokens SET revoked_at=? WHERE id=?", at, token[0]);
            audit(token[0], token[1], "revoked", Json(["reason": Json(why)]));
        }
        return sessions > 0 || live.length > 0;
    }

    // Where a store's file is, written one way however it was reached.
    private static string placeOf(string path)
    {
        import std.path : absolutePath, buildNormalizedPath;

        import headcount.company.context : realPath;

        string full;
        try full = realPath(path);
        catch (Exception) full = buildNormalizedPath(absolutePath(path));
        version (Windows) return full.toLower;
        else return full;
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

    private bool exists(Args...)(string sql, Args args) => !db.execute(sql, args).empty;

    bool hasUsers() => exists("SELECT 1 FROM users LIMIT 1");

    // ── users and grants ──

    private static Registration checked(Registration r)
    {
        r.username = r.username.strip.toLower;
        if (r.username.matchFirst(ctRegex!`^[a-z0-9][a-z0-9._-]{0,63}$`).empty)
            throw new SignInError("A username is 1 to 64 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit.");
        if (!r.email.isNull)
        {
            r.email = r.email.get.strip.toLower;
            if (r.email.get.length > 254 || r.email.get.matchFirst(ctRegex!`^[^\s@]+@[^\s@]+\.[^\s@]+$`).empty) throw new SignInError("Enter a valid email address.");
        }
        r.display_name = r.display_name.strip;
        if (!r.display_name.length || r.display_name.length > 100) throw new SignInError("A display name is 1 to 100 characters.");
        if (r.password.length < 12 || r.password.length > 256) throw new SignInError("A password is 12 to 256 characters.");
        return r;
    }

    /**
     * Register a user. With `first` grants, this is the server's first user: they become an administrator,
     * and the call is refused once anyone is registered. `authorize` runs inside the same transaction, after
     * the slow hashing, so a caller can recheck that it may still do this.
     */
    long createUser(Registration input, Nullable!(Grant[]) first = Nullable!(Grant[]).init, scope void delegate() authorize = null)
    {
        import vibe.crypto.cryptorand : secureRNG;

        const user = checked(input);
        auto salt = new ubyte[16];
        secureRNG.read(salt);
        const hash = hasher(user.password, salt);
        return transaction({
            if (authorize !is null) authorize();
            if (!first.isNull && hasUsers) throw new SignInError("The first Serve user already exists.");
            if (exists("SELECT 1 FROM users WHERE username=? OR email=?", user.username, user.email))
                throw new SignInError("This username or email is already registered.", 409);
            const at = clock.timestamp;
            db.execute("INSERT INTO users (username,email,display_name,salt,password_hash,is_server_admin,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
                user.username, user.email, user.display_name, salt, hash, !first.isNull || user.is_server_admin ? 1 : 0, at, at);
            const id = db.lastInsertRowid;
            if (!first.isNull)
                foreach (grant; first.get) setGrant(id, grant.company_id, Nullable!long(grant.staff_id));
            return id;
        });
    }

    User[] users()
    {
        User[] list;
        foreach (row; db.execute("SELECT id,username,email,display_name,is_server_admin,disabled_at FROM users ORDER BY username"))
            list ~= User(row.peek!long(0), row.peek!string(1), row.peek!(Nullable!string)(2), row.peek!string(3), row.peek!long(4) != 0, row.peek!(Nullable!string)(5));
        return list;
    }

    /// Stop or restore a user's access. Stopping ends their sessions and revokes their tokens; the last active administrator stays.
    void setDisabled(long id, bool disabled, long actor = 0)
    {
        transaction({
            auto user = db.execute("SELECT is_server_admin, disabled_at FROM users WHERE id=?", id);
            if (user.empty) throw new SignInError("Unknown Serve user", 404);
            const admin = user.front.peek!long(0) != 0, active = user.front.peek!(Nullable!string)(1).isNull;
            if (disabled && admin && active && !exists("SELECT 1 FROM users WHERE id<>? AND is_server_admin=1 AND disabled_at IS NULL", id))
                throw new SignInError("Keep at least one active Serve administrator.");
            const at = clock.timestamp;
            db.execute("UPDATE users SET disabled_at=?, updated_at=? WHERE id=?", disabled ? Nullable!string(at) : Nullable!string.init, at, id);
            if (disabled)
            {
                db.execute("UPDATE browser_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL", at, id);
                revokeTokenRows(actor ? actor : id, id, 0);
            }
        });
    }

    /// Let a user act as a person in a company; a null person takes the grant away.
    void setGrant(long user, string company, Nullable!long staff)
    {
        if (!exists("SELECT 1 FROM users WHERE id=?", user)) throw new SignInError("Unknown Serve user", 404);
        if (staff.isNull) db.execute("DELETE FROM user_company_grants WHERE user_id=? AND company_id=?", user, company);
        else db.execute(`INSERT INTO user_company_grants (user_id,company_id,staff_id) VALUES (?,?,?)
            ON CONFLICT (user_id,company_id) DO UPDATE SET staff_id=excluded.staff_id`, user, company, staff.get);
    }

    Grant[] grants()
    {
        Grant[] list;
        foreach (row; db.execute("SELECT user_id,company_id,staff_id FROM user_company_grants"))
            list ~= Grant(row.peek!long(0), row.peek!string(1), row.peek!long(2));
        return list;
    }

    /// Whether anybody can sign in as that person of a company.
    bool reached(string company, long staff)
        => exists("SELECT 1 FROM user_company_grants g JOIN users u ON u.id=g.user_id WHERE g.company_id=? AND g.staff_id=? AND u.disabled_at IS NULL", company, staff);

    /// The person a user acts as in a company, if any.
    Nullable!long staffGrant(long user, string company)
    {
        auto row = db.execute("SELECT staff_id FROM user_company_grants WHERE user_id=? AND company_id=?", user, company);
        return row.empty ? Nullable!long.init : Nullable!long(row.front.peek!long(0));
    }

    // ── signing in ──

    /**
     * Check a login and password and issue a session; null when they do not match. Attempts are limited
     * overall, per login and per address, and a wrong login costs as long as a wrong password. A few wrong
     * passwords stop only the address they came from: strangers must not be able to keep somebody out by guessing.
     * It is held off for a minute, and each time again for twice as long, up to an hour.
     * Who asks to be remembered where nobody is gets a session like any other.
     */
    Nullable!Issued signIn(Credentials input, string device, string address, Duration remember)
    {
        if (remember == Duration.zero) input.remember = false;
        const at = clock;
        bool recent(SysTime t) => at - t < SIGN_IN_WINDOW;
        attempts = attempts.filter!recent.array;
        foreach (key; failures.keys)
        {
            failures[key] = failures[key].filter!recent.array;
            if (!failures[key].length) failures.remove(key);
        }
        const login = input.login.strip.toLower;
        const loginKey = "login:" ~ login, whence = neighbourhood(address), addressKey = "address:" ~ whence;
        foreach (key; waiting.keys)
            if (at - waiting[key].since >= 1.days) waiting.remove(key);
        if (auto wait = whence in waiting)
            if (wait.until > at)
            {
                auto error = new SignInError("Too many sign-in attempts. Try again later.", 429, ((wait.until - at).total!"msecs" + 999) / 1000);
                error.toldBefore = wait.told;
                wait.told = true;
                throw error;
            }
        auto blockedUntil = SysTime.min;
        if (checking >= 2) blockedUntil = at + 1.seconds;
        if (attempts.length >= 120) blockedUntil = max(blockedUntil, attempts[0] + SIGN_IN_WINDOW);
        if (failures.get(loginKey, null).length >= 30) blockedUntil = max(blockedUntil, failures[loginKey][0] + SIGN_IN_WINDOW);
        if (blockedUntil > at)
            throw new SignInError("Too many sign-in attempts. Try again shortly.", 429, ((blockedUntil - at).total!"msecs" + 999) / 1000);
        attempts ~= at;
        checking++;
        scope (exit) checking--;

        long user;
        ubyte[] salt = new ubyte[16], stored = new ubyte[32];
        auto row = db.execute("SELECT id,salt,password_hash FROM users WHERE (username=? OR email=?) AND disabled_at IS NULL", login, login);
        if (!row.empty)
        {
            user = row.front.peek!long(0);
            salt = row.front.peek!(ubyte[])(1).dup;
            stored = row.front.peek!(ubyte[])(2).dup;
        }
        row = ResultRange.init;
        if (!same(hasher(input.password, salt), stored) || !user)
        {
            failures[loginKey] ~= clock;
            failures[addressKey] ~= clock;
            if (failures[addressKey].length >= 5)
            {
                failures.remove(addressKey);
                auto wait = waiting.get(whence, Wait.init);
                const now = clock;
                waiting[whence] = Wait(now + min(1.minutes * (1 << min(wait.rounds, 6)), 1.hours), now, wait.rounds + 1);
            }
            return Nullable!Issued.init;
        }

        failures.remove(addressKey);
        waiting.remove(whence);
        const client = input.mode == SignInMode.token;
        const token = secret(client ? "hc_sess_" : "");
        const signedIn = clock, created = signedIn.timestamp;
        const until = signedIn + remember; // only meaningful when remembered
        const expires = !input.remember ? signedIn + SESSION_LIFETIME : client ? min(until, signedIn + CLIENT_SESSION_LIFETIME) : until;
        const remembered = input.remember ? Nullable!string(until.timestamp) : Nullable!string.init;
        return transaction({
            // The password may have changed, or the user been stopped, while it was being checked.
            if (!exists("SELECT 1 FROM users WHERE id=? AND disabled_at IS NULL AND password_hash=?", user, stored)) return Nullable!Issued.init;
            // An ended session is kept for a while: a client that comes back with it is told so, and a stranger is not.
            db.execute("DELETE FROM browser_sessions WHERE COALESCE(remembered_until, expires_at)<=?", (signedIn - ENDED_KEPT).timestamp);
            db.execute("INSERT INTO browser_sessions (token_hash,user_id,created_at,last_seen_at,expires_at,device,remembered_until) VALUES (?,?,?,?,?,?,?)",
                digest(token), user, created, created, expires.timestamp, device.length > 200 ? device[0 .. 200] : device.length ? device : "", remembered);
            auto issued = Issued(token, expires.timestamp);
            if (client && !remembered.isNull)
            {
                issued.refresh_token = issueRefresh(db.lastInsertRowid);
                issued.refresh_expires_at = remembered;
            }
            return Nullable!Issued(issued);
        });
    }

    /// Who a browser's cookie token belongs to. `touch` records that the session was just used.
    Nullable!Principal browser(string token, bool touch = false)
    {
        return isSecret(token, "") ? session(token, touch) : Nullable!Principal.init;
    }

    /// Who a client program's session token belongs to.
    Nullable!Principal client(string token, bool touch = false)
    {
        return isSecret(token, "hc_sess_") ? session(token, touch) : Nullable!Principal.init;
    }

    private Nullable!Principal session(string token, bool touch)
    {
        const at = clock;
        auto row = db.execute(`SELECT u.id,u.username,u.display_name,u.is_server_admin,s.id,s.last_seen_at
            FROM browser_sessions s JOIN users u ON u.id=s.user_id
            WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>? AND u.disabled_at IS NULL`, digest(token), at.timestamp);
        if (row.empty) return Nullable!Principal.init;
        auto principal = Principal(row.front.peek!long(0), row.front.peek!string(1), row.front.peek!string(2), row.front.peek!long(3) != 0, row.front.peek!long(4));
        const seen = parseTime(row.front.peek!string(5));
        row = ResultRange.init;
        if (touch && (seen.isNull || at - seen.get >= 1.minutes))
            db.execute("UPDATE browser_sessions SET last_seen_at=? WHERE id=?", at.timestamp, principal.session_id);
        return Nullable!Principal(principal);
    }

    /// Whether a token or a refresh credential is one this server once gave out, good or not.
    bool everIssued(string token)
    {
        if (isSecret(token, "hc_sess_")) return exists("SELECT 1 FROM browser_sessions WHERE token_hash=?1 OR replaced_hash=?1", digest(token));
        if (isSecret(token, "hc_pat_")) return exists("SELECT 1 FROM personal_access_tokens WHERE token_hash=?", digest(token));
        return isSecret(token, "hc_ref_") && exists("SELECT 1 FROM session_refresh_credentials WHERE token_hash=?", digest(token));
    }

    private string issueRefresh(long sessionId)
    {
        const token = secret("hc_ref_");
        db.execute("INSERT INTO session_refresh_credentials (token_hash,session_id) VALUES (?,?)", digest(token), sessionId);
        return token;
    }

    /**
     * Renew a remembered client's session. Each refresh credential works once; presenting a spent one means
     * it was copied, so the whole device is signed out.
     */
    Nullable!Issued refresh(string token)
    {
        if (!isSecret(token, "hc_ref_")) return Nullable!Issued.init;
        return transaction({
            const at = clock, hash = digest(token);
            auto row = db.execute(`SELECT s.id,s.user_id,s.remembered_until,r.used_at
                FROM session_refresh_credentials r JOIN browser_sessions s ON s.id=r.session_id JOIN users u ON u.id=s.user_id
                WHERE r.token_hash=? AND s.revoked_at IS NULL AND s.remembered_until>? AND u.disabled_at IS NULL`, hash, at.timestamp);
            if (row.empty) return Nullable!Issued.init;
            const id = row.front.peek!long(0), user = row.front.peek!long(1);
            const until = row.front.peek!string(2);
            const spent = !row.front.peek!(Nullable!string)(3).isNull;
            row = ResultRange.init;
            if (spent)
            {
                revoke(user, id);
                return Nullable!Issued.init;
            }
            const replacement = secret("hc_sess_");
            const expires = min(parseTime(until).get, at + CLIENT_SESSION_LIFETIME).timestamp;
            db.execute("UPDATE session_refresh_credentials SET used_at=? WHERE token_hash=?", at.timestamp, hash);
            db.execute("UPDATE browser_sessions SET replaced_hash=token_hash,token_hash=?,last_seen_at=?,expires_at=? WHERE id=?", digest(replacement), at.timestamp, expires, id);
            return Nullable!Issued(Issued(replacement, expires, Nullable!string(issueRefresh(id)), Nullable!string(until)));
        });
    }

    /// A user's signed-in devices, most recently used first.
    Device[] devices(long user)
    {
        Device[] list;
        foreach (row; db.execute(`SELECT id,created_at,last_seen_at,COALESCE(remembered_until,expires_at),device,remembered_until FROM browser_sessions
                WHERE user_id=? AND revoked_at IS NULL AND COALESCE(remembered_until,expires_at)>? ORDER BY last_seen_at DESC`, user, clock.timestamp))
            list ~= Device(row.peek!long(0), row.peek!string(1), row.peek!string(2), row.peek!string(3), row.peek!string(4), !row.peek!(Nullable!string)(5).isNull);
        return list;
    }

    /// Sign one of a user's devices out.
    void revoke(long user, long session)
    {
        db.execute("UPDATE browser_sessions SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL", clock.timestamp, session, user);
    }

    // ── access tokens ──

    /// Make an access token for a user. The returned secret is the only time it is shown.
    string createToken(long user, NewAccessToken input, out long id)
    {
        const label = input.label.strip;
        if (!label.length || label.length > 100) throw new SignInError("A token label is 1 to 100 characters.");
        const created = clock.timestamp;
        Nullable!string expires;
        if (!input.expires_at.isNull)
        {
            const at = parseTime(input.expires_at.get);
            if (at.isNull) throw new SignInError("An expiry is an ISO-8601 time with an offset.");
            if (at.get.timestamp <= created) throw new SignInError("Choose an expiry in the future.");
            expires = at.get.timestamp;
        }
        Nullable!(string[]) companies;
        if (!input.company_ids.isNull)
        {
            if (!input.company_ids.get.length || input.company_ids.get.length > 100) throw new SignInError("Name 1 to 100 companies, or none to reach all of yours.");
            companies = input.company_ids.get.dup.sort.uniq.array;
        }
        const token = secret("hc_pat_"), prefix = token[0 .. 15];
        long made;
        transaction({
            if (!exists("SELECT 1 FROM users WHERE id=? AND disabled_at IS NULL", user)) throw new SignInError("Sign in required", 401);
            if (!companies.isNull && companies.get.any!(c => staffGrant(user, c).isNull)) throw new SignInError("Choose only companies you can access.", 403);
            db.execute("INSERT INTO personal_access_tokens (token_hash,user_id,prefix,label,scope,company_ids,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)",
                digest(token), user, prefix, label, cast(string) input.scope_,
                companies.isNull ? Nullable!string.init : Nullable!string(serializeToJsonString(companies.get)), created, expires);
            made = db.lastInsertRowid;
            audit(made, user, "created", tokenDetail(prefix, input.scope_, companies, expires));
        });
        id = made;
        return token;
    }

    private static Json tokenDetail(string prefix, TokenScope scope_, Nullable!(string[]) companies, Nullable!string expires)
    {
        import vibe.data.json : serializeToJson;

        auto detail = Json.emptyObject;
        detail["prefix"] = prefix;
        detail["scope"] = cast(string) scope_;
        detail["company_ids"] = companies.isNull ? Json(null) : serializeToJson(companies.get);
        detail["expires_at"] = expires.isNull ? Json(null) : Json(expires.get);
        return detail;
    }

    /// A user's access tokens, newest first.
    AccessToken[] tokens(long user)
    {
        import vibe.data.json : deserializeJson;
        import headcount.db : enumOf;

        AccessToken[] list;
        foreach (row; db.execute(`SELECT id,label,prefix,scope,company_ids,created_at,last_used_at,expires_at,revoked_at
                FROM personal_access_tokens WHERE user_id=? ORDER BY id DESC`, user))
        {
            const companies = row.peek!(Nullable!string)(4);
            list ~= AccessToken(row.peek!long(0), row.peek!string(1), row.peek!string(2), enumOf!TokenScope(row.peek!string(3)),
                companies.isNull ? Nullable!(string[]).init : Nullable!(string[])(deserializeJson!(string[])(parseJsonString(companies.get))),
                row.peek!string(5), row.peek!(Nullable!string)(6), row.peek!(Nullable!string)(7), row.peek!(Nullable!string)(8));
        }
        return list;
    }

    /// Who an access token belongs to. It never carries administrator rights.
    Nullable!Principal accessToken(string token, bool touch = false)
    {
        import vibe.data.json : deserializeJson;
        import headcount.db : enumOf;

        if (!isSecret(token, "hc_pat_")) return Nullable!Principal.init;
        const at = clock;
        auto row = db.execute(`SELECT u.id,u.username,u.display_name,p.id,p.scope,p.company_ids,p.last_used_at
            FROM personal_access_tokens p JOIN users u ON u.id=p.user_id
            WHERE p.token_hash=? AND p.revoked_at IS NULL AND (p.expires_at IS NULL OR p.expires_at>?) AND u.disabled_at IS NULL`, digest(token), at.timestamp);
        if (row.empty) return Nullable!Principal.init;
        Principal principal = {id: row.front.peek!long(0), username: row.front.peek!string(1), display_name: row.front.peek!string(2),
            token_id: row.front.peek!long(3), scope_: enumOf!TokenScope(row.front.peek!string(4))};
        const companies = row.front.peek!(Nullable!string)(5), used = row.front.peek!(Nullable!string)(6);
        row = ResultRange.init;
        if (!companies.isNull) principal.company_ids = deserializeJson!(string[])(parseJsonString(companies.get));
        const last = used.isNull ? Nullable!SysTime.init : parseTime(used.get);
        if (touch && (last.isNull || at - last.get >= 1.minutes))
            db.execute("UPDATE personal_access_tokens SET last_used_at=? WHERE id=?", at.timestamp, principal.token_id);
        return Nullable!Principal(principal);
    }

    /// Revoke one of a user's access tokens, or all of them when `tokenId` is 0. Returns how many were live.
    long revokeTokens(long actor, long user, long tokenId = 0)
    {
        return transaction(() => revokeTokenRows(actor, user, tokenId));
    }

    private long revokeTokenRows(long actor, long user, long tokenId)
    {
        auto live = tokens(user).filter!(t => t.revoked_at.isNull && (!tokenId || t.id == tokenId)).array;
        const at = clock.timestamp;
        foreach (t; live)
        {
            db.execute("UPDATE personal_access_tokens SET revoked_at=? WHERE id=?", at, t.id);
            audit(t.id, actor, "revoked", tokenDetail(t.prefix, t.scope_, t.company_ids, t.expires_at));
        }
        return live.length;
    }

    /// Record what was done with or to an access token: made, revoked, or used to change something.
    void audit(long tokenId, long actor, string action, Json detail)
    {
        db.execute("INSERT INTO pat_audit (pat_id,actor_user_id,action,at,detail) VALUES (?,?,?,?,?)", tokenId, actor, action, clock.timestamp, detail.toString);
    }
}

/// The session token in a Cookie header; null unless exactly one is present.
string browserToken(string cookie)
{
    import std.algorithm : splitter, startsWith;

    auto tokens = cookie.splitter(';').map!(c => c.strip).filter!(c => c.startsWith(SESSION_COOKIE ~ "=")).array;
    return tokens.length == 1 ? tokens[0][SESSION_COOKIE.length + 1 .. $] : null;
}

/// The Set-Cookie value that stores a session token, or clears it when the token is empty.
string browserCookie(string token, bool secure, Duration remember = Duration.zero)
{
    import std.conv : to;

    const age = !token.length ? "; Max-Age=0" : remember != Duration.zero ? "; Max-Age=" ~ remember.total!"seconds".to!string : "";
    return SESSION_COOKIE ~ "=" ~ token ~ "; HttpOnly; SameSite=Lax; Path=/" ~ age ~ (secure ? "; Secure" : "");
}

unittest
{
    import std.exception : collectException, collectExceptionMsg;
    import std.file : exists, remove, tempDir;
    import std.path : buildPath;
    import std.process : thisProcessID;
    import std.conv : to;

    const path = buildPath(tempDir, "headcount-signin-test-" ~ thisProcessID.to!string ~ ".db");
    if (path.exists) remove(path);
    auto store = new SignIn(path);
    scope (exit)
    {
        store.close();
        remove(path);
    }
    // The real hash is slow by design; one round here shows it runs, the rest of the test uses a cheap stand-in.
    assert(passwordHash("correct horse battery", new ubyte[16]).length == 32
        && passwordHash("correct horse battery", new ubyte[16]) != passwordHash("correct horse batterz", new ubyte[16]));
    store.hasher = (string password, const ubyte[] salt) {
        import std.digest.sha : sha256Of;

        return sha256Of(cast(const(ubyte)[]) password ~ salt).dup;
    };

    // The first user is an administrator with their grants; there is only one first user.
    assert(!store.hasUsers);
    assert(collectExceptionMsg(store.createUser(Registration("Manu", Nullable!string.init, "Manu", "short"))) == "A password is 12 to 256 characters.");
    const manu = store.createUser(Registration(" Manu ", Nullable!string("M@Example.com"), "Manu", "correct horse battery"), Nullable!(Grant[])([Grant(0, "main", 7)]));
    assert(store.users == [User(manu, "manu", Nullable!string("m@example.com"), "Manu", true)] && store.staffGrant(manu, "main").get == 7);
    assert(store.reached("main", 7) && !store.reached("main", 8) && !store.reached("other", 7));
    assert(collectExceptionMsg(store.createUser(Registration("x", Nullable!string.init, "X", "correct horse battery"), Nullable!(Grant[])([]))) == "The first Serve user already exists.");
    assert(collectException!SignInError(store.createUser(Registration("manu", Nullable!string.init, "M", "correct horse battery"))).status == 409);
    const bob = store.createUser(Registration("bob", Nullable!string.init, "Bob", "correct horse battery"));
    assert(collectExceptionMsg(store.setDisabled(manu, true)) == "Keep at least one active Serve administrator.");

    // Signing in: by username or email; a wrong password or unknown login gives nothing.
    assert(store.signIn(Credentials("manu", "wrong password!"), "", "1.1.1.1", 30.days).isNull);
    assert(store.signIn(Credentials("nobody", "correct horse battery"), "", "1.1.1.1", 30.days).isNull);
    const cookie = store.signIn(Credentials("M@example.com", "correct horse battery"), "Firefox", "1.1.1.1", 30.days).get;
    assert(cookie.refresh_token.isNull && cookie.token.length == 43);
    auto who = store.browser(cookie.token, true).get;
    assert(who.id == manu && who.is_server_admin && who.interactive && who.credential == "session:1" && who.reaches("anything"));
    assert(store.client(cookie.token).isNull && store.browser("x").isNull && store.accessToken(cookie.token).isNull);

    // A remembered client renews its session with a credential that works once; reuse signs the device out.
    const client = store.signIn(Credentials("bob", "correct horse battery", SignInMode.token, true), "cli", "2.2.2.2", 30.days).get;
    assert(client.token[0 .. 8] == "hc_sess_" && store.client(client.token).get.id == bob && store.browser(client.token).isNull);
    const renewed = store.refresh(client.refresh_token.get).get;
    assert(store.client(client.token).isNull && store.client(renewed.token).get.id == bob && renewed.refresh_expires_at == client.refresh_expires_at);
    assert(store.devices(bob).length == 1 && store.devices(bob)[0].remembered && store.devices(bob)[0].device == "cli");
    assert(store.refresh(client.refresh_token.get).isNull && store.client(renewed.token).isNull && store.refresh(renewed.refresh_token.get).isNull);

    // Access tokens: limited to granted companies, never an administrator, revocable, and audited.
    long id;
    assert(collectException!SignInError(store.createToken(manu, NewAccessToken("ci", TokenScope.read, Nullable!(string[])(["other"])), id)).status == 403);
    assert(collectExceptionMsg(store.createToken(manu, NewAccessToken("ci", TokenScope.read, Nullable!(string[]).init, Nullable!string("2001-01-01T00:00:00Z")), id))
        == "Choose an expiry in the future.");
    const secret = store.createToken(manu, NewAccessToken(" ci ", TokenScope.read, Nullable!(string[])(["main", "main"])), id);
    auto viaToken = store.accessToken(secret, true).get;
    assert(viaToken.id == manu && !viaToken.is_server_admin && !viaToken.interactive && viaToken.scope_ == TokenScope.read
        && viaToken.reaches("main") && !viaToken.reaches("other") && viaToken.credential == "token:1");
    auto listed = store.tokens(manu);
    assert(listed.length == 1 && listed[0].label == "ci" && listed[0].prefix == secret[0 .. 15] && listed[0].company_ids.get == ["main"] && !listed[0].last_used_at.isNull);
    assert(store.revokeTokens(manu, manu) == 1 && store.accessToken(secret).isNull && store.revokeTokens(manu, manu) == 0);
    assert(store.db.execute("SELECT group_concat(action) FROM pat_audit").oneValue!string == "created,revoked");

    // Stopping a user ends their sessions; five wrong passwords stop their address, and nobody else.
    store.createUser(Registration("ann", Nullable!string.init, "Ann", "correct horse battery"), Nullable!(Grant[]).init);
    const ann = store.signIn(Credentials("ann", "correct horse battery"), "", "3.3.3.3", 30.days).get;
    store.setDisabled(store.users[0].id, true, manu);
    assert(store.browser(ann.token).isNull && store.signIn(Credentials("ann", "correct horse battery"), "", "3.3.3.3", 30.days).isNull);
    store.attempts = null;
    foreach (i; 0 .. 5) assert(store.signIn(Credentials("bob", "wrong password!"), "", "4.4.4.4", 30.days).isNull);
    const blocked = collectException!SignInError(store.signIn(Credentials("bob", "correct horse battery"), "", "4.4.4.4", 30.days));
    assert(blocked.status == 429 && blocked.retryAfter > 0 && blocked.retryAfter <= 60 && !blocked.toldBefore);
    assert(collectException!SignInError(store.signIn(Credentials("ann", "correct horse battery"), "", "4.4.4.4", 30.days)).toldBefore);
    // Each time it guesses again it waits for longer, up to an hour. A right password makes good.
    foreach (minutes; [2, 4, 8, 16, 32, 60, 60])
    {
        store.waiting["4.4.4.4"].until = clock;
        foreach (i; 0 .. 5) assert(store.signIn(Credentials("someone", "wrong password!"), "", "4.4.4.4", 30.days).isNull);
        const wait = store.waiting["4.4.4.4"];
        assert(!wait.told && wait.until - wait.since == minutes.minutes, minutes.to!string);
        store.failures = null;
    }
    store.waiting["4.4.4.4"].until = clock;
    assert(!store.signIn(Credentials("bob", "correct horse battery"), "", "4.4.4.4", 30.days).isNull && "4.4.4.4" !in store.waiting);
    assert(!store.signIn(Credentials("bob", "correct horse battery"), "", "5.5.5.5", 30.days).isNull);
    // One that has a whole IPv6 network is one address.
    foreach (i; 0 .. 5) assert(store.signIn(Credentials("nobody-" ~ i.to!string, "wrong password!"), "", "2001:db8:1:2::" ~ i.to!string, 30.days).isNull);
    assert(collectException!SignInError(store.signIn(Credentials("bob", "correct horse battery"), "", "2001:db8:1:2:ffff::1", 30.days)).status == 429);
    assert(!store.signIn(Credentials("bob", "correct horse battery"), "", "2001:db8:1:3::1", 30.days).isNull);
    // Many addresses guessing at one login together stop it for all.
    store.attempts = null;
    foreach (i; 0 .. 30) assert(store.signIn(Credentials("bob", "wrong password!"), "", "6.6.6." ~ i.to!string, 30.days).isNull);
    assert(collectException!SignInError(store.signIn(Credentials("bob", "correct horse battery"), "", "7.7.7.7", 30.days)).status == 429);
    // Where nobody is remembered, asking for it does no harm.
    store.failures = null;
    store.attempts = null;
    const forNow = store.signIn(Credentials("bob", "correct horse battery", SignInMode.token, true), "", "5.5.5.5", Duration.zero).get;
    assert(forNow.refresh_token.isNull && !store.client(forNow.token).isNull);

    assert(bearer("bearer x") == "x" && bearer("Bearer ") is null && bearer("Basic x") is null && bearer(null) is null);

    // What was given out here is known after it has ended, and nothing else is.
    foreach (known; [forNow.token, client.token, renewed.token, client.refresh_token.get, renewed.refresh_token.get, secret]) assert(store.everIssued(known), known);
    foreach (no; ["", "x", secret ~ "x", ann.token, "hc_sess_" ~ secret[7 .. $], "hc_pat_" ~ forNow.token[8 .. $]]) assert(!store.everIssued(no), no);

    // Cookies.
    assert(browserToken("a=1; headcount_session=abc; b=2") == "abc" && browserToken("headcount_session=a; headcount_session=b") is null && browserToken("") is null);
    assert(browserCookie("abc", true, 2.days) == "headcount_session=abc; HttpOnly; SameSite=Lax; Path=/; Max-Age=172800; Secure");
    assert(browserCookie("", false) == "headcount_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
    assert(rememberLifetime("0") == Duration.zero && rememberLifetime() == 30.days && collectException(rememberLifetime("-1")) !is null);

    // Reopening keeps everything; a different SQLite application's file is refused.
    auto cheap = store.hasher;
    store.close();
    store = new SignIn(path);
    store.hasher = cheap;
    assert(store.users.length == 3);

    // A store that was in use before servers had IDs, and a copy made of it in that time: nothing tells one from
    // the other, so what was issued until then ends in both when each is given its ID. Passwords stay.
    import std.file : copy;

    void private_(string file)
    {
        version (Posix)
        {
            import std.conv : octal;
            import std.file : setAttributes;

            setAttributes(file, octal!600);
        }
    }

    const before = store.signIn(Credentials("bob", "correct horse battery", SignInMode.token, true), "", "5.5.5.5", 30.days).get;
    const browsing = store.signIn(Credentials("bob", "correct horse battery"), "", "5.5.5.5", 30.days).get;
    long old;
    const script = store.createToken(bob, NewAccessToken("old", TokenScope.read), old);
    assert(!store.client(before.token).isNull && !store.browser(browsing.token).isNull && !store.accessToken(script).isNull);
    const earlier = path ~ ".earlier";
    store.close();
    copy(path, earlier);
    scope (exit) remove(earlier);
    private_(earlier);
    store = new SignIn(path);
    store.hasher = cheap;
    const first = store.installation("m1");
    assert(first.id.length == 36 && !first.renewed && first.late);
    auto legacy = new SignIn(earlier);
    legacy.hasher = cheap;
    const other = legacy.installation("m1");
    assert(other.late && !other.renewed && other.id != first.id);
    foreach (one; [store, legacy])
    {
        assert(one.client(before.token).isNull && one.refresh(before.refresh_token.get).isNull && one.browser(browsing.token).isNull && one.accessToken(script).isNull);
        assert(one.db.execute("SELECT detail FROM pat_audit ORDER BY id DESC LIMIT 1").oneValue!string
            == `{"reason":"issued before the server had an ID, when a copy of it could not be told from it"}`);
        assert(!one.signIn(Credentials("bob", "correct horse battery"), "", "5.5.5.5", 30.days).isNull);
    }
    legacy.close();
    // That happens once: what is issued from then on is kept. A store nobody had signed in to loses nothing.
    const untouched = path ~ ".new";
    auto blank = new SignIn(untouched);
    scope (exit) remove(untouched);
    assert(blank.installation("m1") == Installation(blank.installation("m1").id));
    blank.close();

    // The server's ID is made once and stays: over a restart, and on a machine that cannot be told from another.
    assert(store.installation("m1") == Installation(first.id) && store.installation("") == Installation(first.id));
    const signedIn = store.signIn(Credentials("bob", "correct horse battery", SignInMode.token, true), "", "5.5.5.5", 30.days).get;
    long kept;
    const access = store.createToken(bob, NewAccessToken("ci", TokenScope.read), kept);
    store.close();
    store = new SignIn(path);
    assert(store.installation("m1") == Installation(first.id) && !store.client(signedIn.token).isNull && !store.accessToken(access).isNull);
    // A copy of the store is another server: a new ID, and nothing the original issued works in it. Passwords stay.
    const elsewhere = path ~ ".copy";
    store.close();
    copy(path, elsewhere);
    scope (exit) remove(elsewhere);
    private_(elsewhere);
    auto copied = new SignIn(elsewhere);
    copied.hasher = cheap;
    const second = copied.installation("m1");
    assert(second.renewed && second.id != first.id && copied.installation("m1") == Installation(second.id));
    assert(copied.client(signedIn.token).isNull && copied.refresh(signedIn.refresh_token.get).isNull && copied.accessToken(access).isNull);
    assert(copied.db.execute("SELECT detail FROM pat_audit ORDER BY id DESC LIMIT 1").oneValue!string == `{"reason":"issued by the server this one is a copy of"}`);
    assert(!copied.signIn(Credentials("bob", "correct horse battery"), "", "5.5.5.5", 30.days).isNull);
    copied.close();
    // The original is untouched by it, and is a copy itself once it is found on another machine.
    store = new SignIn(path);
    assert(store.installation("m1") == Installation(first.id) && !store.client(signedIn.token).isNull);
    const third = store.installation("m2");
    assert(third.renewed && third.id != first.id && third.id != second.id && store.client(signedIn.token).isNull && store.installation("m2").id == third.id);
    // Told by its operator that it is a copy all the same, it is a new server once more, and nobody stays signed in.
    store.hasher = cheap;
    const later = store.signIn(Credentials("bob", "correct horse battery", SignInMode.token, true), "", "5.5.5.5", 30.days).get;
    const fourth = store.installation("m2", true);
    assert(fourth.renewed && fourth.id != third.id && store.client(later.token).isNull && store.installation("m2") == Installation(fourth.id));
}

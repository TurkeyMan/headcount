/**
 * The web server: what a request is allowed to reach and what answers it. `Web.serve` turns a request into
 * a reply without touching a socket, so the whole of it runs in unit tests; `listen` binds it to vibe.d.
 *
 * A request passes these gates in order: a known origin, a credential, same-origin for anything a browser
 * could be tricked into sending, then the company it names and the person the user acts as there.
 *
 * A server that people reach at a public address (`Web.publicly`) stands behind one gate more. It has no pages and
 * takes no cookies. It answers whoever shows a token it gave out, and a login that is properly put. To anything else it
 * says nothing: not what it is, nor what is wrong.
 */
module headcount.web.server;

import core.time : Duration, seconds;
import std.algorithm : any, canFind, count, filter, map, startsWith;
import std.array : array;
import std.conv : to;
import std.regex : ctRegex, matchFirst, Regex;
import std.string : endsWith, indexOf, split, strip, toLower;
import std.typecons : Nullable;

import vibe.core.core : TaskLocal;
import vibe.data.json : Json, parseJsonString, serializeToJson;

import headcount.company : Company;
import headcount.company.founding : establish, finished, Founding, resume, unfinished, unfounded;
import headcount.company.registry : Opened;
import headcount.company.types : ChangedMeanwhile, HeadcountError, Staff, StaffId, StaffKind, StaffStatus;
import headcount.pairs : AccessRefused, PAIR, PAIR_REFUSED, Pairs, PeerAnswer, PROOF;
import records = headcount.records;
import takingIn = headcount.company.imports;
import headcount.records : Records;
import headcount.service.update : Updates;
import headcount.settings : LiveSettings;
import headcount.signature : SIGNATURE_LENGTH;
import headcount.web.files : page, WebFiles;
import headcount.web.signin;

/// A request as the server sees it, independent of the HTTP library.
struct Request
{
    string method = "GET";
    string target = "/"; /// the path and query exactly as sent
    string[][string] headers; /// lowercase name → every value sent
    string address; /// the peer's address
    string delegate(size_t limit) read; /// the body, refused past the limit
    bool delegate() gone; /// whether the peer has hung up; null where that cannot be told

    string header(string name) const
    {
        auto values = name in headers;
        return values !is null && values.length ? (*values)[0] : null;
    }

    bool has(string name) const => (name in headers) !is null;
    bool once(string name) const => has(name) && headers[name].length == 1;
}

/// An open event stream. The connection ends when the credential behind it stops being good.
final class Stream
{
    string credential;
    bool delegate() valid;
    bool ended;
    string company; /// the permanent ID of the company it is for
    bool delegate() managing; /// whether the person behind it manages that company, signed in at a browser
    string[] news; /// events still to be written, each as it goes onto the stream
}

struct Reply
{
    int status = 200;
    string type = "application/json; charset=utf-8";
    const(ubyte)[] content;
    string[string] headers;
    Stream stream; /// set when the reply is an event stream rather than a body

    string text() const => cast(string) content;
}

/// A company this server answers for.
struct Mount
{
    string id, name;
    Company company;
}

/// One call into a company's API, already tied to the person making it.
struct Call
{
    Company company;
    StaffId staff;
    Principal principal;
    string[] captures; /// what the route's pattern captured
    Json body; /// undefined when none was sent
    string[string] query; /// each parameter's first value
    string[][string] queryAll; /// every value of each parameter, in the order given
    bool mayWrite;
    void delegate(Duration) pause; /// waits without keeping the host from its work; null where nothing can be waited for
    void delegate() check; /// refuses a caller who, since asking, has gone or lost the company
    bool delegate() managing; /// whether the caller is, at this moment, signed in at a browser as the same person and manages the company
}

/// A reply that is a file rather than JSON.
struct FileReply
{
    string type;
    immutable(ubyte)[] content;
}

struct Route
{
    string method;
    Regex!char pattern;
    Json delegate(ref Call) run;
    size_t limit = 2_000_000; /// the largest body accepted
    FileReply delegate(ref Call) file; /// set in place of `run` by a route that answers with a file
    bool managersOnly; /// refused to all but a manager signed in at a browser, before its body is read
}

private enum ALREADY_SET_UP = "This server is already set up. Sign in instead.";
private enum MAX_STREAMS = 64, MAX_STREAMS_EACH = 4;
private enum LONGEST_REQUEST = 31_000_000; // a message with images, or an archive with a new version of this server

/// An origin a browser may call from: exactly `https://host[:port]`, or `http://` on this machine.
string exactOrigin(string value, string setting)
{
    auto m = value.matchFirst(ctRegex!`^(https?)://([a-z0-9.-]+|\[[0-9a-f:]+\])(?::([1-9]\d{0,4}))?$`);
    const defaultPort = !m.empty && m[3].length && ((m[1] == "https" && m[3] == "443") || (m[1] == "http" && m[3] == "80"));
    if (m.empty || defaultPort || (m[1] == "http" && m[2] != "localhost" && m[2] != "127.0.0.1"))
        throw new Exception(setting ~ " requires an exact HTTPS origin or an HTTP loopback origin.");
    return value;
}

private Json refusal(string error)
{
    auto j = Json.emptyObject;
    j["ok"] = false;
    j["error"] = error;
    return j;
}

private Json ok()
{
    auto j = Json.emptyObject;
    j["ok"] = true;
    return j;
}

// A request body with exactly the named fields: anything else is not a request this server understands.
private Json strict(Json body, const string[] allowed...)
{
    if (body.type != Json.Type.object) throw new BadRequest;
    foreach (string key, value; body.byKeyValue)
        if (!allowed.canFind(key)) throw new BadRequest;
    return body;
}

private T field(T)(Json body, string name)
{
    const value = body[name];
    static if (is(T == long))
    {
        if (value.type != Json.Type.int_ || value.get!long < 1) throw new BadRequest;
        return value.get!long;
    }
    else static if (is(T == bool))
    {
        if (value.type != Json.Type.bool_) throw new BadRequest;
        return value.get!bool;
    }
    else
    {
        if (value.type != Json.Type.string) throw new BadRequest;
        return value.get!string;
    }
}

private T field(T)(Json body, string name, T otherwise) => body[name].type == Json.Type.undefined ? otherwise : field!T(body, name);

private Nullable!string optional(Json body, string name)
    => body[name].type == Json.Type.undefined ? Nullable!string.init : Nullable!string(field!string(body, name));

/// A request this server cannot read: bad JSON, a missing or mistyped field, an unknown one.
class BadRequest : Exception
{
    this(string file = __FILE__, size_t line = __LINE__)
    {
        super("Invalid request", file, line);
    }
}

final class Web
{
    SignIn store;
    Mount[] mounts; /// the first is the one a bare `/api/...` path means
    WebFiles files;
    Route[] routes; /// the API every company answers
    ushort port;
    string publicOrigin; /// the origin browsers reach this server at, when it is not this machine
    string[] allowedOrigins; /// other origins whose pages may call the API
    bool logRequests; /// write what each company request cost to the error stream
    void delegate(Duration) pause; /// how a request waits for the host's part of it; null when no host runs
    Duration remember;
    Updates updates; /// brings new versions of this server; null when no service runs it
    bool startsPaused; /// a company founded here has all its agents paused until someone resumes them
    Opened delegate(const Founding) founds; /// founds a company and serves it from then on; null when only the one here can be founded
    string noRoom = "This server can hold no other company."; /// why it can take in no more companies; null when it can
    string[][] delegate() facts; /// what the server runs with, for its administrators: each a name and a value
    LiveSettings settings; /// its settings, which administrators can change; null when it has none of its own
    string serverId; /// what this server is known by for good, wherever it is reached
    string serverName; /// what its people call it; may be changed, and may be the same as another server's
    Pairs pairs; /// the access companies here have to others, and what other servers are answered from; null when none is kept
    private Stream[] streams;
    private bool restarting;

    this(SignIn store, Mount[] mounts, WebFiles files, ushort port = 4780)
    {
        this.store = store;
        this.mounts = mounts;
        this.files = files;
        this.port = port;
        remember = rememberLifetime();
        // Stopped right after its first user was stored, a server had no time to note that its setup is over.
        if (store.hasUsers) foreach (m; mounts) m.company.finished();
    }

    /// Answer a request. Never throws: every failure becomes a reply.
    Reply serve(Request req)
    {
        auto reply = answered(req);
        // With requests being reported, one that was refused is too: what was asked, without its query, and what it was told.
        if (logRequests && reply.status >= 400)
        {
            import std.stdio : stderr;

            const mark = req.target.indexOf('?');
            try stderr.writefln("%s %s: refused %s %s", req.method, mark < 0 ? req.target : req.target[0 .. mark], reply.status,
                reply.type.startsWith("application/json") ? cast(const(char)[]) reply.content : "");
            catch (Exception) {}
        }
        return reply;
    }

    /// Whether this server is reached from elsewhere: at an address of its own, which only HTTPS has.
    bool publicly() const => publicOrigin.startsWith("https:");

    // What a stranger is told: nothing. Of all replies only this one has no type, by which a proxy knows to drop the connection.
    private static Reply silence() => Reply(404, null);

    private Reply answered(Request req)
    {
        if (!publicly) return considered(req);
        const mark = req.target.indexOf('?');
        const path = mark < 0 ? req.target : req.target[0 .. mark];
        if (originOf(req) is null || !path.startsWith("/api/")) return silence;
        req.headers.remove("cookie");
        // A server with a company that has access to one here has a key and no sign-in. An answer signed in turn shows that the key was good; any other goes unsaid.
        if (path.startsWith("/api/peer/"))
        {
            auto reply = considered(req);
            return PROOF in reply.headers ? reply : silence;
        }
        // Whoever holds a token that has ended learns so, or its client would not know to sign in again. One made up is met with silence.
        if (req.has("authorization"))
        {
            const token = bearer(req.header("authorization"));
            // What renews a sign-in is not itself one.
            return req.once("authorization") && !token.startsWith("hc_ref_") && store.everIssued(token) ? considered(req) : silence;
        }
        const signsIn = req.method == "POST" && (path == "/api/auth/login" || path == "/api/auth/refresh");
        const asksLeave = req.method == "OPTIONS" && allowedOrigins.canFind(req.header("origin"));
        if (!signsIn && !asksLeave) return silence;
        auto reply = considered(req);
        // That a password was wrong, or that it is time to wait, is said. What makes no sense learns nothing.
        return [200, 204, 401, 429].canFind(reply.status) ? reply : silence;
    }

    private Reply considered(Request req)
    {
        string[string] headers = ["X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store"];
        bool toldBefore;
        auto reply = attempted(req, headers, toldBefore);
        // Whoever goes on guessing after being told to wait is not told again.
        if (toldBefore && publicly) return silence;
        foreach (name, value; headers)
            if (name !in reply.headers) reply.headers[name] = value;
        return reply;
    }

    // `headers` gets what the reply is to carry besides its own, also when it is a refusal: a page elsewhere cannot read one without.
    private Reply attempted(Request req, ref string[string] headers, out bool toldBefore)
    {
        bool credentialExchange;
        try return route(req, headers, credentialExchange);
        catch (SignInError e)
        {
            toldBefore = e.toldBefore;
            auto reply = json(e.status, refusal(e.msg));
            if (e.retryAfter) reply.headers["Retry-After"] = e.retryAfter.to!string;
            return reply;
        }
        catch (BadRequest e) return json(400, refusal("Invalid request"));
        catch (ChangedMeanwhile e)
        {
            // Told apart from other refusals, so that a client can offer what is there now.
            auto why = refusal(e.msg);
            why["code"] = "VERSION_CHANGED";
            return json(409, why);
        }
        catch (AccessRefused e)
        {
            auto why = refusal(e.msg);
            why["code"] = e.code;
            return json(400, why);
        }
        catch (HeadcountError e) return json(400, refusal(e.msg));
        catch (Exception e)
        {
            import vibe.core.log : logError;

            // A failed sign-in exchange may carry what was typed; say only that it failed.
            if (credentialExchange) logError("Credential exchange failed");
            else logError("%s", e);
            return json(500, refusal("Request failed"));
        }
    }

    private static Reply json(int status, Json body)
    {
        return Reply(status, "application/json; charset=utf-8", cast(const(ubyte)[]) body.toString);
    }

    private static Reply missingFile() => json(404, refusal("Web page or asset unavailable. Check the Serve web directory."));

    // The origin this request was addressed to: the configured public one, or this machine by name or address.
    private string originOf(const Request req)
    {
        const host = req.header("host");
        if (publicOrigin.length && host == publicOrigin[publicOrigin.indexOf("://") + 3 .. $]) return publicOrigin;
        foreach (name; ["127.0.0.1", "localhost"])
            if (host == name ~ ":" ~ port.to!string || (port == 80 && host == name)) return "http://" ~ host;
        return null;
    }

    /// Who a browser's cookie says is calling.
    Nullable!Principal browser(const Request req, bool touch = false) => store.browser(browserToken(req.header("cookie")), touch);

    /// Who is calling the API: by an Authorization header when one is sent, else by cookie.
    Nullable!Principal caller(const Request req, bool touch = false)
    {
        if (!req.has("authorization")) return browser(req, touch);
        if (!req.once("authorization")) return Nullable!Principal.init;
        auto m = req.header("authorization").matchFirst(ctRegex!(`^Bearer (\S+)$`, "i"));
        if (m.empty) return Nullable!Principal.init;
        return m[1].startsWith("hc_sess_") ? store.client(m[1], touch) : store.accessToken(m[1], touch);
    }

    private Nullable!Principal interactive(const Request req)
    {
        auto who = caller(req);
        return !who.isNull && who.get.interactive ? who : Nullable!Principal.init;
    }

    private Principal requireAdmin(const Request req)
    {
        auto who = interactive(req);
        if (who.isNull) throw new SignInError("Sign in required", 401);
        if (!who.get.is_server_admin) throw new SignInError("Serve administrator required", 403);
        return who.get;
    }

    /// The person a caller acts as in a company: an active human they were granted, within their token's reach.
    Nullable!Staff staffOf(const Principal who, const Mount mount)
    {
        if (!who.reaches(mount.id)) return Nullable!Staff.init;
        const granted = store.staffGrant(who.id, mount.id);
        return granted.isNull ? Nullable!Staff.init : activeHuman(mount, StaffId(granted.get));
    }

    private static Nullable!Staff activeHuman(T)(const Mount mount, T reference)
    {
        try
        {
            auto staff = (cast() mount.company).org.staff(reference);
            return staff.kind == StaffKind.human && staff.status == StaffStatus.active ? Nullable!Staff(staff) : Nullable!Staff.init;
        }
        catch (HeadcountError) return Nullable!Staff.init;
    }

    private Mount[] visible(const Principal who) => mounts.filter!(m => !staffOf(who, m).isNull).array;

    private static Json named(Mount[] list)
    {
        return Json(list.map!((m) {
            auto j = Json.emptyObject;
            j["id"] = m.id;
            j["name"] = m.name;
            j["uid"] = m.company.uid;
            return j;
        }).array);
    }

    private Json body(Request req, size_t limit)
    {
        if (req.read is null) throw new BadRequest;
        return parsed(req.read(limit));
    }

    private static Json parsed(string raw)
    {
        import headcount.rawjson : nestedWithin;

        enum DEEPEST = 200; // far more than any request means
        if (!nestedWithin(raw, DEEPEST)) throw new BadRequest;
        try return parseJsonString(raw);
        catch (Exception) throw new BadRequest;
    }

    private Reply route(Request req, ref string[string] headers, out bool credentialExchange)
    {
        const origin = originOf(req);
        if (origin is null || !req.target.startsWith("/") || req.target.startsWith("//")) return json(400, refusal("Invalid request origin"));
        const mark = req.target.indexOf('?');
        const pathname = mark < 0 ? req.target : req.target[0 .. mark];
        const isApi = pathname == "/api" || pathname.startsWith("/api/");
        if (!isApi) return clientPage(req);

        headers["Vary"] = "Origin";
        if (req.has("origin"))
        {
            const source = req.header("origin");
            const allowed = allowedOrigins.canFind(source);
            if (!req.once("origin") || (source != origin && !allowed)) return json(403, refusal("Cross-origin request refused"));
            if (allowed)
            {
                headers["Access-Control-Allow-Origin"] = source;
                headers["Access-Control-Expose-Headers"] = "Retry-After";
            }
        }
        return req.method == "OPTIONS" ? preflight(req) : answer(req, origin, pathname, credentialExchange);
    }

    private Reply preflight(const Request req)
    {
        const method = req.header("access-control-request-method");
        const asked = req.header("access-control-request-headers").split(",").map!(h => h.strip.toLower).filter!(h => h.length).array;
        Reply reply;
        if (!req.has("origin") || !allowedOrigins.canFind(req.header("origin")) || !["GET", "HEAD", "POST"].canFind(method)
            || asked.any!(h => !["authorization", "content-type", "x-headcount-user", "x-headcount-sha256"].canFind(h)))
            reply = json(403, refusal("Preflight refused"));
        else
        {
            reply = Reply(204);
            reply.headers["Access-Control-Allow-Methods"] = "GET, HEAD, POST";
            reply.headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type, X-Headcount-User, X-Headcount-SHA256";
        }
        reply.headers["Vary"] = "Origin, Access-Control-Request-Method, Access-Control-Request-Headers";
        return reply;
    }

    // The client's pages and files. They are the same for everybody, and the client asks for the sign-in itself.
    private Reply clientPage(const Request req)
    {
        if (files.directory is null)
        {
            if (req.method != "GET" && req.method != "HEAD") return Reply(405);
            if (req.target != "/") return missingFile();
            auto note = Json.emptyObject;
            note["ok"] = true;
            note["web_ui"] = false;
            note["message"] = "This server has no web client. Check the Serve web directory.";
            return json(200, note);
        }
        const found = files.page(null, req.method, req.target, req.header("if-none-match"));
        if (found.status == 404) return missingFile();
        auto reply = found.status == 200 ? Reply(200, found.file.type, found.file.content) : Reply(found.status);
        if (found.location.length) reply.headers["Location"] = found.location;
        if (found.tag.length)
        {
            reply.headers["ETag"] = found.tag;
            reply.headers["Cache-Control"] = "no-cache"; // kept, but asked about each time: an update shows at once
        }
        return reply;
    }

    private Reply answer(Request req, string origin, string pathname, out bool credentialExchange)
    {
        // Another server signs in as nobody: it shows a key of its pair with each request, or is refused.
        if (pathname.startsWith("/api/peer/")) return peer(req, pathname["/api/peer/".length .. $]);
        const serverApi = pathname == "/api/serve" || pathname.startsWith("/api/serve/");
        credentialExchange = req.method == "POST" && (pathname == "/api/auth/login" || pathname == "/api/auth/refresh" || pathname == "/api/auth/setup");
        const hasAuthorization = req.has("authorization");
        auto actor = caller(req, true);
        const viaToken = !actor.isNull && !actor.get.interactive;
        if (hasAuthorization && actor.isNull)
        {
            auto reply = json(401, refusal("Invalid access token"));
            reply.headers["WWW-Authenticate"] = `Bearer realm="Headcount", error="invalid_token"`;
            return reply;
        }
        if (pathname == "/api/auth/status" && req.method == "GET")
        {
            auto status = Json.emptyObject;
            status["bootstrapped"] = store.hasUsers;
            status["setup"] = canSetUp(req, origin);
            status["remember_allowed"] = remember != Duration.zero;
            return json(200, status);
        }
        const method = viaToken && req.method == "HEAD" ? "GET" : req.method;
        if (viaToken && actor.get.scope_ == TokenScope.read && method != "GET") return json(403, refusal("Read-only access token"));

        if (actor.isNull && !credentialExchange) return json(401, refusal("Sign in required"));
        // A cookie rides along on requests a hostile page starts; anything that acts must come from our own pages.
        if (!hasAuthorization && !credentialExchange && (serverApi || req.has("origin") || req.method == "POST")
            && (req.header("origin") != origin || !req.once("origin")))
            return json(403, refusal("Cross-origin request refused"));
        // An archive is sent as it is. The page that sends it has shown its origin above.
        const isArchive = pathname == "/api/serve/update/upload" && req.header("content-type") == "application/octet-stream";
        if (req.method == "POST" && !isArchive && req.header("content-type").matchFirst(ctRegex!(`^application/json(?:\s*;|$)`, "i")).empty)
            return json(415, refusal("JSON only"));
        if (!hasAuthorization && !credentialExchange && req.has("x-headcount-user") && (actor.isNull || req.header("x-headcount-user") != actor.get.id.to!string))
            return json(401, refusal("Browser account changed. Sign in again."));

        if (serverApi)
        {
            if (viaToken) return json(403, refusal("Interactive sign-in required"));
            auto admin = requireAdmin(req);
            if (pathname == "/api/serve/admin" || pathname.startsWith("/api/serve/admin/")) return adminRoute(req, pathname);
            if (method == "GET" || method == "POST") return controlRoute(req, method, pathname, admin);
            return json(404, refusal("Not found"));
        }
        if (pathname.startsWith("/api/auth/"))
        {
            if (viaToken)
            {
                if (pathname != "/api/auth/me" || method != "GET") return json(403, refusal("Interactive sign-in required"));
                auto me = Json.emptyObject;
                me["id"] = actor.get.id;
                me["username"] = actor.get.username;
                me["display_name"] = actor.get.display_name;
                me["pat_id"] = actor.get.token_id;
                me["scope"] = cast(string) actor.get.scope_;
                return json(200, me);
            }
            return accountRoute(req, pathname, origin, actor);
        }
        if (actor.isNull) return json(401, refusal("Sign in required"));
        const who = actor.get;

        if (method == "GET" && (pathname == "/api/companies" || pathname == "/api/company-registry"))
        {
            auto list = Json.emptyObject;
            list["companies"] = named(visible(who));
            return json(200, list);
        }
        auto scoped = pathname.matchFirst(ctRegex!`^/api/company/([a-zA-Z0-9._-]+)(/.*)?$`);
        const selected = scoped.empty ? null : scoped[1];
        auto chosen = selected is null ? mounts[0 .. 1] : mounts.filter!(m => m.id == selected).array;
        auto staff = chosen.length ? staffOf(who, chosen[0]) : Nullable!Staff.init;
        if ((selected !is null && (!chosen.length || staff.isNull)) || (pathname.startsWith("/api/company/") && scoped.empty))
            return json(404, refusal("Unknown company"));
        const path = scoped.empty ? pathname : "/api" ~ scoped[2];
        if (!scoped.empty && (path == "/api" || !path.matchFirst(ctRegex!`^/api/(?:companies|company-registry|auth|serve)(?:/|$)`).empty))
            return json(404, refusal("Not found"));
        if (staff.isNull) return json(404, refusal("Unknown company"));
        if (req.method == "GET" && path == "/api/events") return events(req, who, chosen[0], staff.get.id);
        return companyRoute(req, method, path, who, chosen[0], staff.get.id);
    }

    // What another server asks for a company it has access to. Whatever is wrong, the refusal is the same.
    private Reply peer(Request req, string what)
    {
        // Much is read only from a server that has just shown its key; from anyone else, a few lines.
        enum SHORT = 16 * 1024, LONGEST = 4 * 1024 * 1024;
        auto said = PeerAnswer(403, PAIR_REFUSED);
        if (pairs !is null && req.method == "POST" && req.read !is null && req.header(PROOF.toLower).length == SIGNATURE_LENGTH)
        {
            string asked;
            try asked = req.read(what == "exchange" && pairs.expecting(req.header(PAIR.toLower)) ? LONGEST : SHORT);
            catch (Exception) asked = null;
            if (asked.length) said = pairs.answer(what, asked, req.header(PROOF.toLower));
        }
        auto reply = Reply(said.status);
        reply.content = cast(const(ubyte)[]) said.text;
        if (said.proof.length) reply.headers[PROOF] = said.proof;
        return reply;
    }

    private Reply companyRoute(Request req, string method, string path, const Principal who, Mount mount, StaffId staff)
    {
        foreach (route; routes)
        {
            if (route.method != method) continue;
            auto m = path.matchFirst(route.pattern);
            if (m.empty) continue;
            auto call = Call(mount.company, staff, cast() who, m.array[1 .. $].map!(c => c.idup).array);
            call.mayWrite = (who.interactive || who.scope_ != TokenScope.read) && req.method != "HEAD";
            call.pause = pause;
            call.check = () {
                if (req.gone !is null && req.gone()) throw new HeadcountError("PR read cancelled.");
                auto current = caller(req);
                auto still = current.isNull ? Nullable!Staff.init : staffOf(current.get, mount);
                if (still.isNull || still.get.id != staff) throw new HeadcountError("Company access changed during the PR read.");
            };
            call.managing = () {
                if (!who.interactive) return false;
                auto current = interactive(req);
                if (current.isNull || current.get.id != who.id || current.get.session_id != who.session_id) return false;
                auto still = staffOf(current.get, mount);
                return !still.isNull && still.get.id == staff && mount.company.org.canManage(still.get);
            };
            call.queryAll = queryOf(req.target);
            foreach (key, values; call.queryAll) call.query[key] = values[0];
            if (route.managersOnly && !call.managing()) return json(403, refusal("Interactive sign-in as a company manager required"));
            if (method == "POST")
            {
                const raw = req.read is null ? "" : req.read(route.limit);
                if (raw.length) call.body = parsed(raw);
                // A grant or the person behind it may have changed while the body was being sent.
                auto current = caller(req);
                if (current.isNull) return json(401, refusal("Sign in required"));
                auto still = staffOf(current.get, mount);
                if (still.isNull || still.get.id != staff) return json(404, refusal("Unknown company"));
                if (route.managersOnly && !call.managing()) return json(403, refusal("Interactive sign-in as a company manager required"));
                if (!who.interactive)
                {
                    auto detail = Json.emptyObject;
                    detail["company_id"] = mount.id;
                    detail["route"] = method ~ " " ~ path;
                    store.audit(who.token_id, who.id, "write", detail);
                }
            }
            if (route.file !is null)
            {
                auto file = route.file(call);
                return Reply(200, file.type, file.content);
            }
            if (!logRequests)
            {
                // A request that keeps the server's thread long is always said.
                import core.time : usecs;
                import std.stdio : stdout;
                import busy = headcount.busy;

                away = 0;
                const work = busy.Work.begin;
                auto answer = route.run(call);
                // What it waited for elsewhere kept nobody else waiting.
                const took = busy.note(busy.kind(method, path), work, away.usecs).total!"msecs";
                if (took >= 100)
                {
                    try
                    {
                        stdout.writefln("[slow] %s %s took %s ms", method, path, took);
                        stdout.flush();
                    }
                    catch (Exception) {}
                }
                return json(200, answer);
            }
            // What the request cost: how long it took, and how much of that was the database.
            import core.time : MonoTime;
            import std.stdio : stderr;

            const before = mount.company.db.work, started = MonoTime.currTime;
            auto result = route.run(call);
            const after = mount.company.db.work;
            stderr.writefln("%s %s: %s ms, %s statements taking %s ms", method, path, (MonoTime.currTime - started).total!"usecs" / 1000.0,
                after.statements - before.statements, (after.time - before.time).total!"usecs" / 1000.0);
            return json(200, result);
        }
        return json(404, refusal("Not found"));
    }

    private static string[][string] queryOf(string target)
    {
        import std.uri : decodeComponent;
        import std.array : replace;

        string[][string] query;
        const mark = target.indexOf('?');
        if (mark < 0) return query;
        foreach (pair; target[mark + 1 .. $].split("&"))
        {
            if (!pair.length) continue;
            const eq = pair.indexOf('=');
            try
            {
                const key = decodeComponent((eq < 0 ? pair : pair[0 .. eq]).replace("+", " "));
                query[key] ~= eq < 0 ? "" : decodeComponent(pair[eq + 1 .. $].replace("+", " "));
            }
            catch (Exception) throw new BadRequest;
        }
        return query;
    }

    // ── a user's own account ──

    // Whether this caller may set the server up: it is new, or was stopped in the middle of its setup, and only somebody at this machine can have started it.
    private bool canSetUp(const Request req, string origin)
    {
        return atThisMachine(req, origin) && mounts.length == 1 && !store.hasUsers && (mounts[0].company.unfounded || !mounts[0].company.unfinished.isNull);
    }

    // Where a caller is. A public server is reached through a proxy on this machine, which adds to a list who it took the request from.
    private string whence(const Request req)
    {
        const forwarded = req.header("x-forwarded-for").split(",");
        return publicly && forwarded.length && (req.address == "127.0.0.1" || req.address == "::1") ? forwarded[$ - 1].strip : req.address;
    }

    private bool atThisMachine(const Request req, string origin)
    {
        if (publicly) return false;
        const forwarded = req.has("forwarded") || req.has("x-forwarded-for");
        return !forwarded && (req.address == "127.0.0.1" || req.address == "::1") && (origin.startsWith("http://127.0.0.1") || origin.startsWith("http://localhost"));
    }

    /// Found the company and make its founder the first user. All of it happens, or none.
    private void setUp(string company, Registration founder)
    {
        if (founder.username.matchFirst(ctRegex!`^[a-z0-9][a-z0-9_-]{0,63}$`).empty)
            throw new SignInError("A username is 1 to 64 lowercase letters, digits, dashes or underscores, starting with a letter or digit.");
        // The person is not known until the company is founded, which waits until the user is certain to be taken.
        auto grants = [Grant.init];
        store.createUser(founder, Nullable!(Grant[])(grants), {
            if (store.hasUsers) throw new SignInError(ALREADY_SET_UP, 409);
            const founding = Founding(company, founder.username, founder.display_name, true);
            auto here = mounts[0].company;
            auto made = here.unfounded && founds !is null ? founds(founding) : Opened(here, company.strip, here.unfounded ? here.establish(founding) : here.resume(founding));
            if (startsPaused) made.company.sessions.holdAll(made.operator, true);
            mounts[0] = Mount(made.company.context.id, made.name, made.company);
            grants[0] = Grant(0, mounts[0].id, made.operator.value);
        });
        mounts[0].company.finished();
    }

    private Reply accountRoute(Request req, string path, string origin, Nullable!Principal actor)
    {
        const hasAuthorization = req.has("authorization");
        const secure = origin.startsWith("https:");
        Reply withCookie(Reply reply, string cookie)
        {
            reply.headers["Set-Cookie"] = cookie;
            return reply;
        }

        // A new server's first call founds its company, and then signs its caller in like any other.
        const setup = path == "/api/auth/setup";
        if ((path == "/api/auth/login" || setup) && req.method == "POST")
        {
            auto input = setup ? strict(body(req, 16_384), "company", "name", "username", "password", "mode", "remember")
                : strict(body(req, 16_384), "login", "password", "mode", "remember");
            const login = field!string(input, setup ? "username" : "login").strip.toLower, password = field!string(input, "password");
            const mode = field!string(input, "mode", "cookie");
            if (!login.length || login.length > 254 || !password.length || password.length > 256 || (mode != "cookie" && mode != "token")) throw new BadRequest;
            const credentials = Credentials(login, password, mode == "token" ? SignInMode.token : SignInMode.cookie, field!bool(input, "remember", false));
            if (hasAuthorization || (credentials.mode == SignInMode.token && req.has("cookie"))) throw new SignInError("Sign-in modes must be used separately", 403);
            if (credentials.mode == SignInMode.cookie && publicly) throw new SignInError("Sign in with a token", 403);
            if (credentials.mode == SignInMode.cookie && req.header("origin") != origin) throw new SignInError("Cross-origin request refused", 403);
            if (setup)
            {
                if (!atThisMachine(req, origin)) throw new SignInError("A new server is set up from the machine it runs on.", 403);
                if (!canSetUp(req, origin)) throw new SignInError(ALREADY_SET_UP, 409);
                setUp(field!string(input, "company"), Registration(login, Nullable!string.init, field!string(input, "name"), password));
            }
            auto issued = store.signIn(credentials, req.header("user-agent"), whence(req), remember);
            if (issued.isNull) throw new SignInError("Invalid sign-in", 401);
            if (credentials.mode == SignInMode.token) return json(200, issuedJson(issued.get));
            if (!actor.isNull)
            {
                store.revoke(actor.get.id, actor.get.session_id);
                sweep();
            }
            return withCookie(json(200, ok()), browserCookie(issued.get.token, secure, credentials.remember ? remember : Duration.zero));
        }
        if (path == "/api/auth/refresh" && req.method == "POST")
        {
            if (remember == Duration.zero) throw new SignInError("Remember me is disabled", 403);
            if (hasAuthorization || req.has("cookie")) throw new SignInError("Refresh requires only a refresh credential", 403);
            const credential = field!string(strict(body(req, 16_384), "refresh_token"), "refresh_token");
            const known = store.everIssued(credential);
            auto issued = store.refresh(credential);
            sweep();
            if (issued.isNull) throw new SignInError("Invalid refresh credential", publicly && !known ? 403 : 401);
            return json(200, issuedJson(issued.get));
        }
        if (actor.isNull) throw new SignInError("Sign in required", 401);
        const who = actor.get;
        Principal current()
        {
            auto now = interactive(req);
            if (now.isNull) throw new SignInError("Sign in required", 401);
            return now.get;
        }

        if (path == "/api/auth/me" && req.method == "GET")
        {
            auto me = Json.emptyObject;
            me["id"] = who.id;
            me["username"] = who.username;
            me["display_name"] = who.display_name;
            me["is_server_admin"] = who.is_server_admin ? 1 : 0;
            me["session_id"] = who.session_id;
            me["server"] = Json(["id": Json(serverId), "name": Json(serverName)]);
            return json(200, me);
        }
        if (path == "/api/auth/sessions" && req.method == "GET")
        {
            auto list = Json.emptyObject;
            list["sessions"] = serializeToJson(store.devices(who.id));
            list["current"] = who.session_id;
            return json(200, list);
        }
        if (path == "/api/auth/logout" && req.method == "POST")
        {
            store.revoke(who.id, who.session_id);
            sweep();
            return hasAuthorization ? json(200, ok()) : withCookie(json(200, ok()), browserCookie("", secure));
        }
        if (path == "/api/auth/sessions/revoke" && req.method == "POST")
        {
            const session = field!long(strict(body(req, 16_384), "session_id"), "session_id");
            const now = current();
            store.revoke(now.id, session);
            sweep();
            return !hasAuthorization && session == now.session_id ? withCookie(json(200, ok()), browserCookie("", secure)) : json(200, ok());
        }
        if (path == "/api/auth/tokens" && req.method == "GET")
        {
            auto list = Json.emptyObject;
            list["tokens"] = Json(store.tokens(who.id).map!tokenJson.array);
            list["companies"] = named(visible(who));
            return json(200, list);
        }
        if (path == "/api/auth/tokens" && req.method == "POST")
        {
            auto input = strict(body(req, 16_384), "label", "scope", "company_ids", "expires_at");
            const scope_ = field!string(input, "scope");
            if (scope_ != "read" && scope_ != "read_write") throw new BadRequest;
            auto wanted = NewAccessToken(field!string(input, "label"), scope_ == "read" ? TokenScope.read : TokenScope.readWrite);
            if (input["company_ids"].type != Json.Type.undefined)
            {
                if (input["company_ids"].type != Json.Type.array) throw new BadRequest;
                string[] ids;
                foreach (id; input["company_ids"])
                {
                    if (id.type != Json.Type.string || !id.get!string.length || id.get!string.length > 128) throw new BadRequest;
                    ids ~= id.get!string;
                }
                wanted.company_ids = ids;
            }
            wanted.expires_at = optional(input, "expires_at");
            const now = current();
            const reachable = visible(now).map!(m => m.id).array;
            if (!wanted.company_ids.isNull && wanted.company_ids.get.any!(c => !reachable.canFind(c))) throw new SignInError("Choose only companies you can access.", 403);
            long id;
            const token = store.createToken(now.id, wanted, id);
            auto made = Json.emptyObject;
            made["id"] = id;
            made["token"] = token;
            return json(201, made);
        }
        if (path == "/api/auth/tokens/revoke" && req.method == "POST")
        {
            auto input = strict(body(req, 16_384), "token_id");
            const now = current();
            auto result = Json.emptyObject;
            result["revoked"] = store.revokeTokens(now.id, now.id, field!long(input, "token_id", 0));
            sweep();
            return json(200, result);
        }
        return json(404, refusal("Not found"));
    }

    // What a client that signs in by itself is given: its credentials, and which server issued them.
    private Json issuedJson(const Issued issued)
    {
        auto j = Json.emptyObject;
        j["server_id"] = serverId;
        j["token"] = issued.token;
        j["expires_at"] = issued.expires_at;
        if (!issued.refresh_token.isNull)
        {
            j["refresh_token"] = issued.refresh_token.get;
            j["refresh_expires_at"] = issued.refresh_expires_at.get;
        }
        return j;
    }

    private static Json tokenJson(AccessToken t)
    {
        static Json text(Nullable!string v) => v.isNull ? Json(null) : Json(v.get);
        auto j = Json.emptyObject;
        j["id"] = t.id;
        j["label"] = t.label;
        j["prefix"] = t.prefix;
        j["scope"] = cast(string) t.scope_;
        j["company_ids"] = t.company_ids.isNull ? Json(null) : serializeToJson(t.company_ids.get);
        j["created_at"] = t.created_at;
        j["last_used_at"] = text(t.last_used_at);
        j["expires_at"] = text(t.expires_at);
        j["revoked_at"] = text(t.revoked_at);
        return j;
    }

    // ── administering the server's users ──

    private Reply adminRoute(Request req, string path)
    {
        const method = req.method;
        if (path == "/api/serve/admin" && (method == "GET" || method == "POST"))
        {
            auto view = Json.emptyObject;
            view["users"] = Json(store.users.map!((u) {
                auto j = Json.emptyObject;
                j["id"] = u.id;
                j["username"] = u.username;
                j["email"] = u.email.isNull ? Json(null) : Json(u.email.get);
                j["display_name"] = u.display_name;
                j["is_server_admin"] = u.is_server_admin ? 1 : 0;
                j["disabled_at"] = u.disabled_at.isNull ? Json(null) : Json(u.disabled_at.get);
                return j;
            }).array);
            view["grants"] = serializeToJson(store.grants);
            view["companies"] = named(mounts);
            view["adds_companies"] = noRoom is null;
            return json(200, view);
        }
        if (method != "GET" && method != "POST") return json(404, refusal("Not found"));
        auto userTokens = path.matchFirst(ctRegex!`^/api/serve/admin/users/([1-9]\d*)/tokens$`);
        if (!userTokens.empty)
        {
            auto list = Json.emptyObject;
            list["tokens"] = Json(store.tokens(userTokens[1].to!long).map!tokenJson.array);
            return json(200, list);
        }
        if (method != "POST") return json(404, refusal("Not found"));
        switch (path)
        {
        case "/api/serve/admin/users":
            auto input = strict(body(req, 16_384), "username", "email", "display_name", "password", "is_server_admin");
            auto made = Json.emptyObject;
            // Hashing takes a moment; the caller must still be an administrator when the user is written.
            made["id"] = store.createUser(Registration(field!string(input, "username"), optional(input, "email"), field!string(input, "display_name"),
                field!string(input, "password"), field!bool(input, "is_server_admin", false)), Nullable!(Grant[]).init, { requireAdmin(req); });
            return json(201, made);
        case "/api/serve/admin/users/disabled":
            auto input = strict(body(req, 16_384), "user_id", "disabled");
            store.setDisabled(field!long(input, "user_id"), field!bool(input, "disabled"), requireAdmin(req).id);
            sweep();
            return json(200, ok());
        case "/api/serve/admin/tokens/revoke":
            auto input = strict(body(req, 16_384), "user_id", "token_id");
            auto result = Json.emptyObject;
            result["revoked"] = store.revokeTokens(requireAdmin(req).id, field!long(input, "user_id"), field!long(input, "token_id", 0));
            sweep();
            return json(200, result);
        case "/api/serve/admin/companies":
            // Another company, with the administrator who asks for it as its first person.
            auto input = strict(body(req, 16_384), "name", "handle");
            const admin = requireAdmin(req);
            if (noRoom !is null) throw new SignInError(noRoom, 409);
            auto made = founds(Founding(field!string(input, "name"), field!string(input, "handle", admin.username), admin.display_name));
            mounts ~= Mount(made.company.context.id, made.name, made.company);
            store.setGrant(admin.id, made.company.context.id, Nullable!long(made.operator.value));
            sweep();
            auto added = named(mounts[$ - 1 .. $])[0];
            added["staff_handle"] = made.company.org.staff(made.operator).handle;
            return json(200, added);
        case "/api/serve/admin/grants":
            auto input = strict(body(req, 16_384), "user_id", "company_id", "staff_handle");
            requireAdmin(req);
            const company = field!string(input, "company_id");
            auto mount = mounts.filter!(m => m.id == company).array;
            auto staff = mount.length ? activeHuman(mount[0], field!string(input, "staff_handle")) : Nullable!Staff.init;
            if (staff.isNull) throw new SignInError("Choose an active human staff member in a mounted company.");
            store.setGrant(field!long(input, "user_id"), company, Nullable!long(staff.get.id.value)); // the sign-in store keeps a company's staff ID as a bare number
            sweep();
            return json(200, ok());
        case "/api/serve/admin/grants/revoke":
            auto input = strict(body(req, 16_384), "user_id", "company_id");
            requireAdmin(req);
            store.setGrant(field!long(input, "user_id"), field!string(input, "company_id"), Nullable!long.init);
            sweep();
            return json(200, ok());
        default:
            return json(404, refusal("Not found"));
        }
    }

    // ── running the server itself ──

    /// The person a pause of the whole server is put down to: who the administrator is in the server's own company, else its owner.
    private StaffId answerable(const Principal admin)
    {
        auto staff = staffOf(admin, mounts[0]);
        return staff.isNull ? StaffId(mounts[0].company.db.get("SELECT owner_id FROM company")["owner_id"].get!long) : staff.get.id;
    }

    // A pause or restart of the first company is one of every company here. A server that runs no agents has neither.
    private Reply controlRoute(Request req, string method, string path, Principal admin)
    {
        auto company = mounts[0].company;
        if (company.host.running is null) return json(404, refusal("Not found"));
        Json held()
        {
            auto hold = company.sessions.hold;
            return hold.isNull ? Json(null) : serializeToJson(hold.get);
        }

        switch (path)
        {
        case "/api/serve/status":
            long running;
            foreach (m; mounts) running += m.company.db.get("SELECT COUNT(*) AS n FROM sessions WHERE status='running'")["n"].get!long;
            import headcount.busy : heap;

            const h = heap();
            auto memory = Json(["used": Json(h.used), "free": Json(h.free), "collections": Json(h.collections), "stopped_ms": Json(h.collecting.total!"msecs"), "longest_ms": Json(h.longest.total!"msecs")]);
            import headcount.about : VERSION;

            return json(200, Json(["version": Json(VERSION), "running": Json(running), "paused": held(), "restart_requested": Json(restarting), "heap": memory]));
        case "/api/serve/update", "/api/serve/update/check", "/api/serve/update/install", "/api/serve/update/upload", "/api/serve/update/back", "/api/serve/update/automatic":
            return updateRoute(req, method, path["/api/serve/update".length .. $]);
        case "/api/serve/settings":
            if (method == "POST")
            {
                auto wanted = strict(body(req, 65_536), "changes")["changes"];
                // Without any this only answers: a browser says where a page came from when it posts, and not when it gets.
                if (wanted.type == Json.Type.undefined) wanted = Json.emptyObject;
                if (wanted.type != Json.Type.object) throw new SignInError("Give changes: each setting's key with its new value, or null to take it out.");
                string[string] changes;
                foreach (string key, value; wanted)
                {
                    if (value.type == Json.Type.null_) changes[key] = null;
                    else if (value.type == Json.Type.string) changes[key] = value.get!string.length ? value.get!string : "";
                    else if (value.type == Json.Type.int_ || value.type == Json.Type.bool_) changes[key] = value.toString;
                    else throw new SignInError("\"" ~ key ~ "\" must be given as a text, a whole number, true, false or null.");
                }
                import headcount.config : ConfigError;

                if (changes.length && settings is null) break;
                if (changes.length) try settings.change(changes, admin.username);
                catch (ConfigError e) throw new SignInError(e.msg);
            }
            Json[] rows;
            if (facts !is null) foreach (s; facts()) rows ~= Json(["key": Json(s[0]), "observed": Json(s[1])]);
            auto shown = settings is null ? Json.emptyObject : settings.view();
            shown["rows"] = Json(rows);
            return json(200, shown);
        case "/api/serve/pause":
            if (method != "POST") break;
            company.sessions.holdAll(answerable(admin), field!bool(strict(body(req, 16_384), "paused"), "paused"));
            return json(200, Json(["paused": held()]));
        case "/api/serve/restart":
            if (method != "POST") break;
            const dryRun = field!bool(strict(body(req, 16_384), "dry_run"), "dry_run", true);
            Json[] interrupted, queued;
            foreach (m; mounts)
            {
                auto plan = m.company.host.restartPlan();
                foreach (kind; ["interrupted", "queued"])
                    foreach (session; plan[kind])
                    {
                        session["company_id"] = m.id;
                        (kind == "queued" ? queued : interrupted) ~= session;
                    }
            }
            if (!dryRun)
            {
                company.host.restart(answerable(admin), false);
                restarting = true;
            }
            return json(200, Json(["dry_run": Json(dryRun), "requested": Json(!dryRun), "interrupted": Json(interrupted), "queued": Json(queued)]));
        default:
            break;
        }
        return json(404, refusal("Not found"));
    }

    // New versions of the server. One that was put in place runs once the server is restarted.
    private Reply updateRoute(Request req, string method, string what)
    {
        import headcount.about : VERSION;

        if (updates is null)
        {
            if (what.length) return json(409, refusal("This server is not run by its service, so it cannot be updated from here."));
            return json(200, Json(["version": Json(VERSION), "service": Json(false)]));
        }
        if (what.length)
        {
            if (method != "POST") return json(404, refusal("Not found"));
            switch (what)
            {
            case "/check":
                updates.check();
                break;
            case "/install":
                updates.install(field!string(strict(body(req, 16_384), "version"), "version", null));
                break;
            case "/upload":
                auto archive = req.read(LONGEST_REQUEST);
                updates.take(archive, req.header("x-headcount-sha256"));
                break;
            case "/automatic":
                updates.automatic(field!string(strict(body(req, 16_384), "mode"), "mode"));
                break;
            default:
                updates.goBack();
                break;
            }
        }
        auto state = updates.state();
        state["service"] = true;
        return json(200, state);
    }

    // ── the event stream ──

    private Reply events(Request req, const Principal who, Mount mount, StaffId staff)
    {
        const credential = who.credential;
        streams = streams.filter!(s => !s.ended).array;
        if (streams.length >= MAX_STREAMS || streams.count!(s => s.credential == credential) >= MAX_STREAMS_EACH)
            throw new SignInError("Too many event connections", 429);
        auto stream = new Stream;
        stream.credential = credential;
        stream.valid = () {
            auto current = caller(req);
            if (current.isNull || current.get.credential != credential) return false;
            auto still = staffOf(current.get, mount);
            return !still.isNull && still.get.id == staff;
        };
        stream.company = mount.company.uid;
        stream.managing = () {
            if (!who.interactive || !stream.valid()) return false;
            return mount.company.org.canManage(mount.company.org.staff(staff));
        };
        streams ~= stream;
        auto reply = Reply(200, "text/event-stream; charset=utf-8");
        reply.headers["X-Accel-Buffering"] = "no";
        reply.stream = stream;
        return reply;
    }

    /// Tell the managers of a company who have a page open that a request for access has changed: which one, and nothing of it.
    void accessChanged(string company, string request)
    {
        foreach (stream; streams)
            if (!stream.ended && stream.company == company && stream.managing()) stream.news ~= "event: access.changed\ndata: " ~ Json(["request": Json(request)]).toString ~ "\n\n";
    }

    /// End every event stream whose credential is no longer good. Called whenever sessions, tokens or grants change.
    void sweep()
    {
        foreach (stream; streams)
        {
            bool good;
            try good = !stream.ended && stream.valid();
            catch (Exception) good = false; // a stream that cannot be checked is closed
            if (!good) stream.ended = true;
        }
        streams = streams.filter!(s => !s.ended).array;
    }

    void closeStreams()
    {
        foreach (stream; streams) stream.ended = true;
        streams = null;
    }
}

version (unittest)
{
    /// A request as a browser on this machine would send it.
    Request testRequest(string method, string target, string cookie = null, string body = null)
    {
        auto req = Request(method, target);
        req.headers["host"] = ["127.0.0.1:4780"];
        req.address = "127.0.0.1";
        if (cookie.length) req.headers["cookie"] = [SESSION_COOKIE ~ "=" ~ cookie];
        if (method == "POST")
        {
            req.headers["origin"] = ["http://127.0.0.1:4780"];
            req.headers["content-type"] = ["application/json"];
            req.read = (size_t limit) {
                if (body.length > limit) throw new HeadcountError("Request too large");
                return body;
            };
        }
        return req;
    }
}

// A new server is set up once, from its own machine, and whoever does it is signed in by it.
unittest
{
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import std.process : thisProcessID;

    import headcount.company.context : CompanyContext, realPath;
    import headcount.company.org : Hire;
    import headcount.db : DB;

    const dir = buildPath(realPath(tempDir), "headcount-setup-test-" ~ thisProcessID.to!string);
    scope (exit) if (exists(dir)) rmdirRecurse(dir);
    mkdirRecurse(buildPath(dir, "app"));
    write(buildPath(dir, "app", "index.html"), "<p>app");
    auto company = new Company(new DB(new CompanyContext(buildPath(dir, "company"))));
    scope (exit) company.close();
    auto store = new SignIn(buildPath(dir, "auth.db"));
    scope (exit) store.close();
    store.hasher = (string password, const ubyte[] salt) {
        import std.digest.sha : sha256Of;

        return sha256Of(cast(const(ubyte)[]) password ~ salt).dup;
    };
    auto web = new Web(store, [Mount(company.context.id, "Headcount", company)], new WebFiles(dir));
    web.serverId = "s-1";
    Json reply(Reply r) => parseJsonString(r.text);
    Json status(string[string] headers = null)
    {
        auto req = testRequest("GET", "/api/auth/status");
        foreach (name, value; headers) req.headers[name] = [value];
        return reply(web.serve(req));
    }

    Request ask(string password = "correct horse battery", string username = "ada", string more = "")
    {
        return testRequest("POST", "/api/auth/setup", null, `{"company":"Acme Ltd","name":"Ada Lovelace","username":"` ~ username ~ `","password":"` ~ password ~ `"` ~ more ~ `}`);
    }

    assert(status["setup"] == true && status["bootstrapped"] == false && status(["x-forwarded-for": "10.0.0.8"])["setup"] == false);
    auto far = ask();
    far.address = "10.0.0.8";
    assert(web.serve(far).status == 403);
    auto page = ask();
    page.headers["origin"] = ["https://evil.example"];
    assert(web.serve(page).status == 403);

    // What is refused leaves the server as new as it was.
    foreach (bad; [ask("short"), ask("correct horse battery", "ada.l"), ask("correct horse battery", "ada", `,"admin":true`)]) assert(web.serve(bad).status == 400);
    assert(status["setup"] == true && !store.hasUsers && company.org.directors.length == 0);

    web.startsPaused = true;
    const answer = reply(web.serve(ask("correct horse battery", "ada", `,"mode":"token","remember":true`)));
    assert(answer["token"].get!string.startsWith("hc_sess_") && answer["refresh_token"].type == Json.Type.string);
    auto mine = testRequest("GET", "/api/companies");
    mine.headers["authorization"] = ["Bearer " ~ answer["token"].get!string];
    const list = reply(web.serve(mine))["companies"];
    assert(list.length == 1 && list[0]["id"] == "acme-ltd" && list[0]["name"] == "Acme Ltd" && list[0]["uid"].get!string.length == 36);
    assert(answer["server_id"] == "s-1" && reply(web.serve(mine))["companies"][0]["uid"] == list[0]["uid"]);
    assert(store.users.length == 1 && store.users[0].is_server_admin && !company.sessions.hold().isNull);
    assert(status["setup"] == false && status["bootstrapped"] == true && web.serve(ask()).status == 409);

    // An administrator adds another company and is in it at once. A server that can hold no other says so.
    Reply add(string input, string token = answer["token"].get!string)
    {
        auto req = testRequest("POST", "/api/serve/admin/companies", null, input);
        if (token.length) req.headers["authorization"] = ["Bearer " ~ token];
        return web.serve(req);
    }

    bool adds()
    {
        auto req = testRequest("POST", "/api/serve/admin", null, "{}");
        req.headers["authorization"] = mine.headers["authorization"];
        return reply(web.serve(req))["adds_companies"].get!bool;
    }

    assert(add(`{"name":"Bolt"}`, null).status == 401 && add(`{"name":"Bolt"}`).status == 409 && add(`{"name":"Bolt","home":"/etc"}`).status == 400 && !adds);
    Company bolt;
    scope (exit) if (bolt !is null) bolt.close();
    web.founds = (const Founding given) {
        assert(given == Founding("Bolt", "ada", "Ada Lovelace"));
        bolt = new Company(new DB(new CompanyContext(buildPath(dir, "bolt"))));
        const founder = bolt.establish(given);
        return Opened(bolt, given.company, founder);
    };
    web.noRoom = null;
    assert(adds);
    const added = reply(add(`{"name":"Bolt"}`));
    assert(added["id"] == "bolt" && added["name"] == "Bolt" && added["staff_handle"] == "ada", added.toString);
    assert(reply(web.serve(mine))["companies"].length == 2);
    auto there = testRequest("GET", "/api/company/bolt/state");
    there.headers["authorization"] = mine.headers["authorization"];
    assert(web.serve(there).status != 403 && web.serve(there).status != 401);

    // A server that is stopped with its first company listed and no user stored can still be set up when it starts again.
    import std.exception : collectExceptionMsg;
    import headcount.company.registry : addCompany, openAll, readRegistry;

    const place = buildPath(dir, "serve");
    mkdirRecurse(place);
    auto early = new SignIn(buildPath(place, "auth.db"));
    early.hasher = store.hasher;
    auto empty = new Company(new DB(new CompanyContext(buildPath(place, "company"))));
    web = new Web(early, [Mount(empty.context.id, "Headcount", empty)], new WebFiles(dir));
    web.founds = (const Founding given) {
        addCompany(place, null, Founding("Acmee", given.handle, given.name, given.setsUp)).company.close();
        throw new Exception("stopped");
    };
    collectExceptionMsg(web.serve(ask()));
    assert(!early.hasUsers && buildPath(place, "companies.json").exists);
    empty.close();
    early.close();
    auto late = new SignIn(buildPath(place, "auth.db"));
    scope (exit) late.close();
    late.hasher = store.hasher;
    auto again = openAll(readRegistry(buildPath(place, "companies.json")));
    auto cut = again[0].company;
    scope (exit) cut.close();
    const first = again[0].operator;
    web = new Web(late, [Mount(cut.context.id, "Acmee", cut)], new WebFiles(dir));
    web.founds = (const Founding) { assert(false); };
    assert(status["setup"] == true);
    auto done = web.serve(ask("correct horse battery", "adam", `,"mode":"token"`));
    assert(done.status == 200 && status["setup"] == false && late.staffGrant(late.users[0].id, "acmee").get == first.value, done.text);
    mine.headers["authorization"] = ["Bearer " ~ reply(done)["token"].get!string];
    assert(reply(web.serve(mine))["companies"][0]["name"] == "Acme Ltd");

    // Its setup is over with that. A company that is founded is nobody's to take, though its founder is alone there and the server has no users.
    auto none = new SignIn(buildPath(dir, "none.db"));
    scope (exit) none.close();
    none.hasher = store.hasher;
    web = new Web(none, [Mount(cut.context.id, "Acmee", cut)], new WebFiles(dir));
    assert(status["setup"] == false && web.serve(ask()).status == 409 && !none.hasUsers && cut.org.staff(first).name == "Ada Lovelace");
    // Nor is one whose setup was cut short, once somebody else is there.
    auto other = new Company(new DB(new CompanyContext(buildPath(dir, "other"))));
    scope (exit) other.close();
    other.establish(Founding("Cog", "ada", "Ada", true));
    web = new Web(none, [Mount(other.context.id, "Cog", other)], new WebFiles(dir));
    assert(status["setup"] == true);
    other.org.hire(Hire(handle: "bob", name: "Bob", kind: StaffKind.human, position: "director"));
    assert(status["setup"] == false && web.serve(ask()).status == 409);
}

unittest
{
    import core.time : days;
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, remove, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import std.process : thisProcessID;

    import headcount.company : testCompany;
    import headcount.company.host : Host, HostState;
    import headcount.company.org : Hire;

    assert(exactOrigin("https://hc.example.com", "X") == "https://hc.example.com" && exactOrigin("http://localhost:4780", "X").length);
    foreach (bad; ["http://example.com", "https://example.com/", "https://*.example.com", "https://example.com:443", "ftp://x"])
        assert(collectExceptionMsg(exactOrigin(bad, "X")) == "X requires an exact HTTPS origin or an HTTP loopback origin.", bad);

    const dir = buildPath(tempDir, "headcount-web-test-" ~ thisProcessID.to!string);
    foreach (folder; ["app", "core"]) mkdirRecurse(buildPath(dir, folder));
    scope (exit) rmdirRecurse(dir);
    write(buildPath(dir, "app", "index.html"), "<p>app");
    write(buildPath(dir, "core", "api.js"), "1");

    auto company = testCompany();
    scope (exit) company.db.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    company.org.hire(Hire(handle: "ada", kind: StaffKind.agent));
    auto store = new SignIn(buildPath(dir, "auth.db"));
    scope (exit) store.close();
    store.hasher = (string password, const ubyte[] salt) {
        import std.digest.sha : sha256Of;

        return sha256Of(cast(const(ubyte)[]) password ~ salt).dup;
    };
    auto web = new Web(store, [Mount("main", "Main", company)], new WebFiles(dir));
    web.serverId = "s-2";
    web.serverName = "PC";
    web.routes = [Route("GET", cast(Regex!char) ctRegex!`^/api/whoami$`, (ref Call call) {
        auto j = Json.emptyObject;
        j["handle"] = call.company.org.staff(call.staff).handle;
        j["write"] = call.mayWrite;
        return j;
    }), Route("POST", cast(Regex!char) ctRegex!`^/api/echo/(\w+)$`, (ref Call call) {
        if (call.captures[0] == "changed") throw new ChangedMeanwhile("It is another now.");
        auto j = Json.emptyObject;
        j["name"] = call.captures[0];
        j["body"] = call.body;
        return j;
    })];
    Json reply(Reply r) => parseJsonString(r.text);

    // Only requests addressed to this server are answered, and unsafe paths never reach the file system.
    auto elsewhere = testRequest("GET", "/");
    elsewhere.headers["host"] = ["evil.example"];
    assert(web.serve(elsewhere).status == 400 && web.serve(testRequest("GET", "//x")).status == 400);
    assert(web.serve(testRequest("GET", "/../secret")).status == 404);

    // Signed out: the client, which asks for the sign-in itself, and nothing else. Other addresses lead to it.
    auto front = web.serve(testRequest("GET", "/app/"));
    assert(front.status == 200 && front.text == "<p>app" && front.type == "text/html; charset=utf-8" && front.headers["X-Frame-Options"] == "DENY" && front.headers["Cache-Control"] == "no-cache");
    auto again = testRequest("GET", "/app/");
    again.headers["if-none-match"] = [front.headers["ETag"]];
    assert(web.serve(again).status == 304 && !web.serve(again).content.length);
    assert(web.serve(testRequest("GET", "/core/api.js")).type == "text/javascript; charset=utf-8" && web.serve(testRequest("GET", "/core/none.js")).status == 404);
    foreach (from, to; ["/": "/app/?was=/", "/login": "/app/#/", "/account": "/app/#/", "/c/main/": "/app/?was=/c/main/"])
    {
        auto way = web.serve(testRequest("GET", from));
        assert(way.status == 302 && way.headers["Location"] == to && way.headers["Cache-Control"] == "no-store", from);
    }
    assert(web.serve(testRequest("POST", "/", null, "{}")).status == 405);
    assert(reply(web.serve(testRequest("GET", "/api/auth/status")))["bootstrapped"] == false);
    assert(web.serve(testRequest("GET", "/api/companies")).status == 401);
    // Without a client the root says so, and the API is the same.
    auto pageless = new Web(store, [Mount("main", "Main", company)], new WebFiles);
    assert(reply(pageless.serve(testRequest("GET", "/")))["web_ui"] == false && pageless.serve(testRequest("GET", "/app/")).status == 404 && pageless.serve(testRequest("POST", "/", null, "{}")).status == 405 && pageless.serve(testRequest("GET", "/api/companies")).status == 401);

    // Signing in sets a cookie; a wrong password, a foreign origin and a non-JSON body are refused.
    store.createUser(Registration("manu", Nullable!string.init, "Manu", "correct horse battery"), Nullable!(Grant[])([Grant(0, "main", manu.value)]));
    assert(web.serve(testRequest("POST", "/api/auth/login", null, `{"login":"manu","password":"wrong password!"}`)).status == 401);
    assert(web.serve(testRequest("POST", "/api/auth/login", null, `{"login":"manu","password":"x","extra":1}`)).status == 400);
    auto foreign = testRequest("POST", "/api/auth/login", null, `{"login":"manu","password":"correct horse battery"}`);
    foreign.headers["origin"] = ["https://evil.example"];
    assert(web.serve(foreign).status == 403);
    auto form = testRequest("POST", "/api/auth/login", null, "login=manu");
    form.headers["content-type"] = ["application/x-www-form-urlencoded"];
    assert(web.serve(form).status == 415);
    auto signedIn = web.serve(testRequest("POST", "/api/auth/login", null, `{"login":"Manu","password":"correct horse battery"}`));
    assert(signedIn.status == 200 && signedIn.headers["Set-Cookie"].startsWith("headcount_session="));
    const cookie = signedIn.headers["Set-Cookie"]["headcount_session=".length .. $].split(";")[0];
    auto me = reply(web.serve(testRequest("GET", "/api/auth/me", cookie)));
    assert(me["username"] == "manu" && me["is_server_admin"] == 1 && me["session_id"] == 1 && me["server"]["id"] == "s-2" && me["server"]["name"] == "PC");

    // Signed in: companies, the client as before, and the company's API by either address.
    assert(reply(web.serve(testRequest("GET", "/api/companies", cookie)))["companies"][0]["name"] == "Main");
    assert(web.serve(testRequest("GET", "/app/", cookie)).text == "<p>app" && web.serve(testRequest("GET", "/", cookie)).headers["Location"] == "/app/?was=/");
    assert(web.serve(testRequest("GET", "/api/company/other/whoami", cookie)).status == 404);
    auto self = reply(web.serve(testRequest("GET", "/api/whoami", cookie)));
    assert(self["handle"] == "manu" && self["write"] == true);
    assert(reply(web.serve(testRequest("GET", "/api/company/main/whoami", cookie)))["handle"] == "manu");
    assert(web.serve(testRequest("GET", "/api/company/main/auth/me", cookie)).status == 404 && web.serve(testRequest("GET", "/api/nothing", cookie)).status == 404);
    auto echoed = reply(web.serve(testRequest("POST", "/api/echo/hello?x=1", cookie, `{"a":[1]}`)));
    assert(echoed["name"] == "hello" && echoed["body"]["a"][0] == 1);
    assert(web.serve(testRequest("POST", "/api/echo/hello", cookie, "{not json")).status == 400);
    auto late = web.serve(testRequest("POST", "/api/echo/changed", cookie, "{}"));
    assert(late.status == 409 && reply(late)["code"] == "VERSION_CHANGED" && reply(late)["error"] == "It is another now.");

    // A cookie alone is not enough to act: the request must come from our own pages, as the same user.
    auto forged = testRequest("POST", "/api/echo/x", cookie, "{}");
    forged.headers["origin"] = ["https://evil.example"];
    assert(web.serve(forged).status == 403);
    auto bare = testRequest("POST", "/api/echo/x", cookie, "{}");
    bare.headers.remove("origin");
    assert(web.serve(bare).status == 403);
    auto stale = testRequest("GET", "/api/whoami", cookie);
    stale.headers["x-headcount-user"] = ["99"];
    assert(web.serve(stale).status == 401);

    // An access token reaches the API without a cookie or an origin; a read-only one cannot write.
    auto made = reply(web.serve(testRequest("POST", "/api/auth/tokens", cookie, `{"label":"ci","scope":"read","company_ids":["main"]}`)));
    Request withToken(string method, string target, string body = null)
    {
        auto req = testRequest(method, target, null, body);
        req.headers.remove("origin");
        req.headers["authorization"] = ["Bearer " ~ made["token"].get!string];
        return req;
    }

    assert(reply(web.serve(withToken("GET", "/api/whoami")))["write"] == false);
    assert(reply(web.serve(withToken("POST", "/api/echo/x", "{}")))["error"] == "Read-only access token");
    assert(reply(web.serve(withToken("GET", "/api/auth/me")))["scope"] == "read" && web.serve(withToken("GET", "/api/auth/tokens")).status == 403);
    assert(web.serve(withToken("GET", "/api/serve/admin")).status == 403);
    auto wrong = testRequest("GET", "/api/whoami");
    wrong.headers["authorization"] = ["Bearer hc_pat_" ~ "a".repeat(43)];
    assert(web.serve(wrong).status == 401 && web.serve(wrong).headers["WWW-Authenticate"].length);
    assert(reply(web.serve(testRequest("GET", "/api/auth/tokens", cookie)))["tokens"][0]["label"] == "ci");

    // Administration: users and grants. A grant must name an active human of a mounted company.
    assert(reply(web.serve(testRequest("POST", "/api/serve/admin/users", cookie, `{"username":"bob","display_name":"Bob","password":"correct horse battery"}`)))["id"] == 2);
    assert(reply(web.serve(testRequest("POST", "/api/serve/admin/grants", cookie, `{"user_id":2,"company_id":"main","staff_handle":"ada"}`)))["error"]
        == "Choose an active human staff member in a mounted company.");
    auto admin = reply(web.serve(testRequest("POST", "/api/serve/admin", cookie, "{}")));
    assert(admin["users"].length == 2 && admin["grants"][0]["company_id"] == "main" && admin["grants"][0]["staff_id"] == 1);
    auto bob = web.serve(testRequest("POST", "/api/auth/login", null, `{"login":"bob","password":"correct horse battery"}`));
    const bobCookie = bob.headers["Set-Cookie"]["headcount_session=".length .. $].split(";")[0];
    assert(web.serve(testRequest("POST", "/api/serve/admin", bobCookie, "{}")).status == 403);

    assert(web.serve(testRequest("POST", "/api/serve/admin/claude-retry", cookie, "{}")).status == 404);

    // An administrator pauses and restarts the server itself, once it runs agents.
    Json control(string what, string body = "{}") => reply(web.serve(testRequest("POST", "/api/serve/" ~ what, cookie, body)));
    assert(control("status")["error"] == "Not found");
    static final class Runs : Host
    {
        bool asked;

        HostState state() => HostState(1, "2026-01-01T00:00:00.000Z", true);
        void restart(StaffId by) { asked = true; }
        void refreshUsage(string account = null) {}
        size_t usagePending() => 0;
    }

    auto host = new Runs;
    company.host.running = host;
    scope (exit) company.host.running = null;
    web.facts = () => [["Serve home", "D:\\serve"]];
    assert(web.serve(testRequest("POST", "/api/serve/status", bobCookie, "{}")).status == 403);
    assert(control("status")["paused"].type == Json.Type.null_ && control("status")["restart_requested"] == false && control("settings")["rows"][0]["observed"] == "D:\\serve");
    // Its settings are the administrators' to change, while it runs.
    {
        import std.file : exists, readText, remove, tempDir, write;
        import std.path : buildPath;

        const file = buildPath(tempDir, "headcount-web-settings.conf");
        if (file.exists) remove(file);
        scope (exit) if (file.exists) remove(file);
        web.settings = new LiveSettings(file, null, null);
        scope (exit) web.settings = null;
        string model;
        web.settings.on("model", (value) { return { model = value; }; });
        const changed = control("settings", `{"changes":{"model":"haiku","max_agents":20,"port":4791}}`);
        assert(model == "haiku" && readText(file).canFind("max_agents = 20\n") && changed["restart_needed"] == true && changed["rows"].length == 1 && changed["settings"].length > 20);
        assert(control("settings", `{"changes":{"model":null,"port":null}}`)["restart_needed"] == false && model is null && readText(file) == "max_agents = 20\n");
        // It is told without a change too, also what is wrong with the file.
        write(file, "what\n");
        foreach (asked; [`{}`, `{"changes":{}}`]) assert(control("settings", asked)["fault"].type == Json.Type.string);
        write(file, "max_agents = 20\n");
        assert(control("settings", `{}`)["fault"].type == Json.Type.undefined);
        auto refused = web.serve(testRequest("POST", "/api/serve/settings", cookie, `{"changes":{"max_agents":"none"}}`));
        assert(refused.status == 400 && reply(refused)["error"].get!string.startsWith(`"max_agents" must be a whole number`));
        assert(web.serve(testRequest("POST", "/api/serve/settings", bobCookie, `{"changes":{"max_agents":1}}`)).status == 403 && readText(file) == "max_agents = 20\n");
        assert(web.serve(testRequest("POST", "/api/serve/settings", cookie, `{"changes":[1]}`)).status == 400);
    }
    assert(control("pause", `{"paused":true}`)["paused"]["paused_by"] == "manu" && !company.sessions.hold.isNull);
    assert(control("pause", `{"paused":false}`)["paused"].type == Json.Type.null_ && company.sessions.hold.isNull);
    assert(control("restart", `{"dry_run":true}`)["requested"] == false && !host.asked);
    assert(control("restart", `{"dry_run":false}`)["requested"] == true && host.asked && control("status")["restart_requested"] == true);
    assert(web.serve(testRequest("GET", "/api/whoami", bobCookie)).status == 404);

    // It is updated from here only when its service runs it, and only by them.
    {
        import std.file : write;
        import std.path : buildPath;
        import headcount.about : VERSION;
        import headcount.service.slots : clear, PROGRAM, Slots, testFolder;

        assert(control("status")["version"] == VERSION);
        assert(control("update")["service"] == false && control("update/check")["error"] == "This server is not run by its service, so it cannot be updated from here.");
        const root = testFolder("served");
        scope (exit) clear(root);
        write(buildPath(root, PROGRAM), "");
        auto slots = new Slots(root);
        slots.install([PROGRAM], VERSION);
        web.updates = new Updates(root, VERSION, null);
        scope (exit) web.updates = null;
        assert(web.serve(testRequest("POST", "/api/serve/update/upload", bobCookie, "{}")).status == 403);
        assert(control("update")["service"] == true && control("update")["staged"].type == Json.Type.null_);
        assert(control("update/back")["error"] == "There is no earlier version to go back to.");
        assert(control("update")["automatic"] == "tell" && control("update/automatic", `{"mode":"install"}`)["automatic"] == "install"
            && control("update/automatic", `{"mode":"now"}`)["error"] == "Choose install, tell or off.");
        assert(control("update/install", `{"version":"../up"}`)["error"] == `There is no version "../up".` && control("update/elsewhere")["error"] == "Not found");
        // An archive comes as it is, and what became of it is said once it was looked at.
        auto handed = testRequest("POST", "/api/serve/update/upload", cookie, "not an archive");
        handed.headers["x-headcount-sha256"] = ["00"];
        handed.headers["content-type"] = ["application/octet-stream"];
        for (auto state = reply(web.serve(handed));; state = control("update"))
        {
            import core.thread : Thread;
            import core.time : msecs;

            if (state["doing"].type == Json.Type.null_)
            {
                assert(state["error"].get!string.startsWith("The archive is not the one meant"), state.toString);
                break;
            }
            Thread.sleep(5.msecs);
        }
    }

    // The event stream ends when its session does; each credential may hold only a few.
    auto stream = web.serve(testRequest("GET", "/api/events", cookie));
    assert(stream.stream !is null && stream.type == "text/event-stream; charset=utf-8" && stream.stream.valid());
    foreach (i; 0 .. 3) assert(web.serve(testRequest("GET", "/api/events", cookie)).stream !is null);
    assert(web.serve(testRequest("GET", "/api/events", cookie)).status == 429);
    assert(web.serve(testRequest("POST", "/api/auth/logout", cookie, "{}")).headers["Set-Cookie"].canFind("Max-Age=0"));
    assert(stream.stream.ended && web.serve(testRequest("GET", "/api/whoami", cookie)).status == 401);

    // Cross-origin callers are refused unless their origin is allowed, and then told so.
    web.allowedOrigins = ["https://app.example"];
    auto pre = testRequest("OPTIONS", "/api/whoami");
    pre.headers["origin"] = ["https://app.example"];
    pre.headers["access-control-request-method"] = ["GET"];
    pre.headers["access-control-request-headers"] = ["Authorization, Content-Type"];
    assert(web.serve(pre).status == 204 && web.serve(pre).headers["Access-Control-Allow-Methods"] == "GET, HEAD, POST"
        && web.serve(pre).headers["Access-Control-Allow-Origin"] == "https://app.example");
    pre.headers["origin"] = ["https://evil.example"];
    assert(web.serve(pre).status == 403);
    // What it is refused it can read too, whether that was a reply or an error.
    foreach (asked; [testRequest("POST", "/api/auth/login", null, `{"login":"manu","password":"wrong password!","mode":"token"}`),
        testRequest("POST", "/api/auth/login", null, `{"login":1}`), testRequest("GET", "/api/whoami"), testRequest("GET", "/api/missing", cookie)])
    {
        asked.headers["origin"] = ["https://app.example"];
        const refused = web.serve(asked);
        assert(refused.status >= 400 && refused.headers["Access-Control-Allow-Origin"] == "https://app.example" && refused.headers["Vary"] == "Origin"
            && refused.headers["X-Content-Type-Options"] == "nosniff", asked.target ~ " " ~ refused.status.to!string);
    }
}

private string repeat(string s, size_t n)
{
    import std.array : replicate;

    return replicate(s, n);
}

// End an answer that has nothing in it, and say so: a proxy would otherwise wait for more until the connection ends.
private void writeNothing(Response)(scope Response res) @safe
{
    if (res.statusCode == 204 || res.statusCode == 304) return res.writeVoidBody(); // these never have anything
    res.headers["Content-Length"] = "0";
    res.bodyWriter.flush();
}

unittest
{
    import vibe.http.server : createTestHTTPServerResponse;
    import vibe.stream.memory : createMemoryOutputStream;

    foreach (status, length; [404: true, 403: true, 204: false, 304: false])
    {
        auto sent = createMemoryOutputStream();
        auto res = createTestHTTPServerResponse(sent);
        res.statusCode = status;
        writeNothing(res);
        const text = (() @trusted => cast(string) sent.data.idup)();
        assert(text.canFind("Content-Length: 0\r\n") == length && !text.canFind("Content-Type") && text.endsWith("\r\n\r\n"), text);
    }
}

/// Serve a client's files at a port of their own, to whoever asks. Nothing else of this server can be reached there. The client is told to ask `server`.
auto listenForPages(WebFiles files, string server, ushort port, string address = "127.0.0.1")
{
    import vibe.http.common : httpMethodString;
    import vibe.http.server : HTTPServerOption, HTTPServerRequest, HTTPServerResponse, HTTPServerSettings, listenHTTP;

    auto settings = new HTTPServerSettings;
    settings.port = port;
    settings.bindAddresses = [address];
    settings.maxRequestSize = 1; // nothing is sent here
    settings.options = HTTPServerOption.none;
    version (Posix) settings.options |= HTTPServerOption.reuseAddress;
    settings.serverString = null;
    return listenHTTP(settings, (scope HTTPServerRequest req, scope HTTPServerResponse res) @trusted {
        const found = files.page(server, httpMethodString(req.method), req.requestURI, req.headers.get("If-None-Match", null));
        res.statusCode = found.status;
        if (found.location.length) res.headers["Location"] = found.location;
        foreach (name, value; ["X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"]) res.headers[name] = value;
        if (found.tag.length)
        {
            res.headers["ETag"] = found.tag;
            res.headers["Cache-Control"] = "no-cache"; // kept, but asked about each time: an update shows at once
        }
        if (found.status == 200) res.writeBody(found.file.content, found.file.type);
        else writeNothing(res);
    });
}

// A long record, read on a worker thread while the request that asked waits without holding the server's.
private bool warmOnWorker(shared(Records) records, long session, size_t entries) @trusted nothrow
{
    try (cast() records).warm(session, entries);
    catch (Exception) {}
    return true;
}

unittest
{
    import core.time : days;
    import std.array : replicate;
    import std.file : mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import std.uuid : randomUUID;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;

    // Nobody who is not signed in reaches anything, whatever is asked for and however. One route takes every path there is and
    // tells that it was reached, so that it does not matter which routes the server has.
    const dir = buildPath(tempDir, "headcount-closed-test-" ~ randomUUID().toString);
    mkdirRecurse(buildPath(dir, "app"));
    scope (exit) rmdirRecurse(dir);
    write(buildPath(dir, "app", "index.html"), "CLIENT");
    auto company = testCompany();
    scope (exit) company.db.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id, bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.human)).id;
    auto store = new SignIn(buildPath(dir, "auth.db"));
    scope (exit) store.close();
    store.hasher = (string password, const ubyte[] salt) {
        import std.digest.sha : sha256Of;

        return sha256Of(cast(const(ubyte)[]) password ~ salt).dup;
    };
    auto web = new Web(store, [Mount("main", "Main", company)], new WebFiles(dir));
    string reached;
    foreach (method; ["GET", "POST"])
        web.routes ~= Route(method, cast(Regex!char) ctRegex!`^(.*)$`, (ref Call call) {
            reached = call.captures[0];
            return Json("SECRET");
        });

    // Every kind of sign-in that is none.
    enum PASSWORD = "correct horse battery";
    store.createUser(Registration("manu", Nullable!string.init, "Manu", PASSWORD), Nullable!(Grant[])([Grant(0, "main", manu.value)]));
    store.createUser(Registration("bob", Nullable!string.init, "Bob", PASSWORD));
    store.setGrant(2, "main", Nullable!long(bob.value));
    string session(string login, SignInMode mode) => store.signIn(Credentials(login, PASSWORD, mode, true), "", "", 30.days).get.token;
    const good = session("manu", SignInMode.token), goodCookie = session("manu", SignInMode.cookie);
    const ended = session("manu", SignInMode.token), endedCookie = session("manu", SignInMode.cookie);
    foreach (token; [ended, endedCookie]) store.revoke(1, (token == ended ? store.client(token) : store.browser(token)).get.session_id);
    long id;
    const revoked = store.createToken(1, NewAccessToken("a", TokenScope.readWrite), id);
    store.revokeTokens(1, 1);
    const stopped = session("bob", SignInMode.token), stoppedCookie = session("bob", SignInMode.cookie), stoppedToken = store.createToken(2, NewAccessToken("b", TokenScope.readWrite), id);
    store.setDisabled(2, true, 1);
    const refresh = store.signIn(Credentials("manu", PASSWORD, SignInMode.token, true), "", "", 30.days).get.refresh_token.get;

    static struct Shown
    {
        string authorization, cookie;
        bool ours; // a token this server gave out, and which has ended
    }

    const Shown[] none = [Shown(), Shown("Bearer"), Shown("Bearer null"), Shown("Basic bWFudTpjb3JyZWN0IGhvcnNlIGJhdHRlcnk="), Shown("Bearer " ~ goodCookie), Shown("Bearer " ~ refresh),
        Shown("Bearer " ~ good ~ " "), Shown(good), Shown("Bearer hc_sess_" ~ "0".replicate(43)), Shown("Bearer hc_pat_" ~ "0".replicate(43)),
        Shown("Bearer " ~ ended, null, true), Shown("Bearer " ~ revoked, null, true), Shown("Bearer " ~ stopped, null, true), Shown("Bearer " ~ stoppedToken, null, true),
        Shown(null, endedCookie), Shown(null, stoppedCookie), Shown(null, good), Shown(null, "x")];
    const paths = ["/", "/login", "/account", "/app", "/app/", "/app/index.html", "/app/none.js", "/auth.db", "/c/main", "/c/main/", "/c/main/state", "/companies", "/favicon.ico", "/.env", "/wp-login.php",
        "/api", "/api/", "/api/state", "/api/companies", "/api/company-registry", "/api/company/main/state", "/api/company/main/", "/api/company/none/state", "/api/company/main/tool/staff_hire", "/api/events",
        "/api/company/main/events", "/api/attachment/A-1", "/api/serve", "/api/serve/admin", "/api/serve/admin/users", "/api/serve/admin/users/1/tokens", "/api/serve/status", "/api/serve/settings", "/api/serve/pause",
        "/api/serve/restart", "/api/serve/update", "/api/serve/update/install", "/api/serve/update/upload", "/api/serve/update/back", "/api/serve/update/automatic", "/api/auth/me", "/api/auth/sessions", "/api/auth/sessions/revoke",
        "/api/auth/tokens", "/api/auth/tokens/revoke", "/api/auth/logout", "/api/auth/setup", "/api/auth/status/", "/api/auth/login/", "/api/AUTH/login", "/api//state", "/api/../api/state", "/api/%2e%2e/state",
        "/api/peer/prepare", "/api/peer/hello", "/api/peer/exchange", "/api/state?token=" ~ good, "/api/state#x", "/api/state;x", "//api/state", "http://127.0.0.1:4780/api/state", "*", ""];
    foreach (openly; [true, false])
    {
        if (!openly) web.publicOrigin = "https://hc.example.com";
        const own = openly ? "127.0.0.1:4780" : "hc.example.com", origin = openly ? "http://127.0.0.1:4780" : web.publicOrigin;
        foreach (who; none)
            foreach (path; paths)
                foreach (method; ["GET", "POST", "HEAD", "PUT", "DELETE", "PATCH", "OPTIONS", "TRACE"])
                    foreach (host; [own, "127.0.0.1:4780", "elsewhere.example"])
                    {
                        auto req = testRequest(method, path, who.cookie, "{}");
                        req.headers["host"] = [host];
                        req.headers["origin"] = [origin];
                        if (who.authorization.length) req.headers["authorization"] = [who.authorization];
                        auto reply = web.serve(req);
                        const what = method ~ " " ~ path ~ " to " ~ host ~ " by " ~ who.authorization ~ who.cookie ~ ": " ~ reply.status.to!string ~ " " ~ reply.text;
                        assert(reached is null && !("Set-Cookie" in reply.headers) && reply.stream is null, what);
                        // The client is all there is to see, and that only here. Every other page leads to it.
                        const page = openly && host != "elsewhere.example" && ["GET", "HEAD"].canFind(method) && !path.startsWith("/api");
                        assert(!reply.text.canFind("SECRET") && (!reply.text.canFind("CLIENT") || (page && path.startsWith("/app/"))), what);
                        assert(reply.status >= 400 || (page && (reply.status == 200 || reply.headers["Location"].startsWith("/app/"))), what);
                        if (openly) continue;
                        // At a public address a stranger is told nothing at all; only who once was signed in learns that this has ended.
                        const told = who.ours && host != "elsewhere.example" && path.startsWith("/api/") && !path.startsWith("/api/peer/");
                        if (!told) assert(reply.status == 404 && reply.type is null && !reply.content.length && !reply.headers.length, what);
                        else assert(reply.status == (method == "OPTIONS" || host != own ? 403 : 401), what);
                    }
    }

    // A browser that is signed in here is nobody at a public address; and beside a bad token its cookie is not looked at.
    Reply withCookie(string host, string authorization = null)
    {
        auto req = testRequest("GET", "/api/state", goodCookie);
        req.headers["host"] = [host];
        if (authorization.length) req.headers["authorization"] = [authorization];
        return web.serve(req);
    }

    assert(withCookie("hc.example.com").type is null && withCookie("hc.example.com", "Bearer x").type is null);
    web.publicOrigin = null;
    assert(withCookie("127.0.0.1:4780", "Bearer x").status == 401 && reached is null);
    assert(withCookie("127.0.0.1:4780").status == 200 && reached == "/api/state");
    web.publicOrigin = "https://hc.example.com";

    // The same server answers those who do sign in there, with a token and in no other way.
    Request signIn(string mode, string password, string from = "9.9.9.9")
    {
        auto req = testRequest("POST", "/api/auth/login", null, `{"login":"manu","password":"` ~ password ~ `","mode":"` ~ mode ~ `","remember":true}`);
        req.headers["host"] = ["hc.example.com"];
        req.headers["x-forwarded-for"] = ["1.1.1.1, " ~ from];
        req.headers.remove("origin");
        return req;
    }

    const issued = parseJsonString(web.serve(signIn("token", PASSWORD)).text);
    auto ask = testRequest("GET", "/api/state");
    ask.headers["host"] = ["hc.example.com"];
    ask.headers["authorization"] = ["Bearer " ~ issued["token"].get!string];
    assert(web.serve(ask).status == 200 && reached == "/api/state");
    ask.target = "/login";
    assert(web.serve(ask).type is null);
    assert(web.serve(signIn("cookie", PASSWORD)).type is null && web.serve(signIn("other", PASSWORD)).type is null);
    // A wrong password is said to be wrong. Who guesses is told to wait, once, and then not heard: they alone, though all come through the same proxy.
    foreach (i; 0 .. 5) assert(web.serve(signIn("token", "wrong password!")).status == 401);
    auto held = web.serve(signIn("token", PASSWORD));
    assert(held.status == 429 && held.headers["Retry-After"].length);
    foreach (i; 0 .. 3) assert(web.serve(signIn("token", PASSWORD)).type is null);
    assert(web.serve(signIn("token", PASSWORD, "8.8.8.8")).status == 200 && web.serve(ask).type is null);
    ask.target = "/api/state";
    assert(web.serve(ask).status == 200);
    // A login that is not properly put is not answered, whatever is wrong with it.
    foreach (wrong; ["", "{", "[]", `{"login":"manu"}`, `{"login":"manu","password":"x"}`, `{"login":"","password":"x","mode":"token"}`, `{"login":1,"password":"x","mode":"token"}`,
            `{"login":"manu","password":"x","mode":"token","more":1}`, "login=manu&password=x"])
        foreach (type; ["application/json", "application/x-www-form-urlencoded", "text/plain"])
        {
            auto odd = testRequest("POST", "/api/auth/login", null, wrong);
            odd.headers["host"] = ["hc.example.com"];
            odd.headers["content-type"] = [type];
            odd.headers.remove("origin");
            assert(web.serve(odd).type is null, wrong ~ " as " ~ type);
        }
    // Renewing works with what was given for it. A spent one is told so, and one made up is not.
    Reply renew(string credential)
    {
        auto req = testRequest("POST", "/api/auth/refresh", null, `{"refresh_token":"` ~ credential ~ `"}`);
        req.headers["host"] = ["hc.example.com"];
        req.headers.remove("origin");
        return web.serve(req);
    }

    const credential = issued["refresh_token"].get!string;
    assert(renew("hc_ref_" ~ "0".replicate(43)).type is null && renew("x").type is null);
    assert(renew(credential).status == 200 && web.serve(ask).status == 401 && renew(credential).status == 401);
    // A page of a client hosted elsewhere may ask whether it may ask, when it is one of those allowed.
    web.allowedOrigins = ["https://app.example"];
    auto leave = testRequest("OPTIONS", "/api/state");
    leave.headers["host"] = ["hc.example.com"];
    leave.headers["origin"] = ["https://app.example"];
    leave.headers["access-control-request-method"] = ["GET"];
    assert(web.serve(leave).status == 204);
    leave.headers["origin"] = ["https://other.example"];
    assert(web.serve(leave).type is null);
}

private void readElsewhere(Records records, long session, size_t entries)
{
    import core.time : MonoTime;
    import vibe.core.concurrency : async;

    const began = MonoTime.currTime;
    async(&warmOnWorker, cast(shared) records, session, entries).getResult();
    away = away + (MonoTime.currTime - began).total!"usecs";
}

// A job run on another thread while the request that asked for it waits without holding the server's.
private void waitAside(void delegate() job)
{
    import core.time : MonoTime;
    import vibe.core.sync : createSharedManualEvent;
    import headcount.background : background;

    const began = MonoTime.currTime;
    auto done = createSharedManualEvent();
    const before = done.emitCount;
    background({
        scope (exit) done.emit();
        job();
    });
    done.waitUninterruptible(before);
    away = away + (MonoTime.currTime - began).total!"usecs";
}

// How long the request being answered has waited without holding the server's thread, in microseconds.
private TaskLocal!long away;

// The slow password hash, run on a worker thread so the event loop keeps answering meanwhile.
private immutable(ubyte)[] hashOnWorker(string password, immutable(ubyte)[] salt) @trusted
{
    import std.exception : assumeUnique;

    return assumeUnique(passwordHash(password, salt));
}

/**
 * Bind a server to this machine's loopback address and start answering. Returns once it is listening; the
 * caller runs the event loop.
 */
auto listen(Web web, string address = "127.0.0.1")
{
    import core.time : msecs;
    import vibe.core.concurrency : async;
    import vibe.core.core : sleep;
    import vibe.http.common : httpMethodString;
    import vibe.http.server : HTTPServerOption, HTTPServerErrorInfo, HTTPServerRequest, HTTPServerResponse, HTTPServerSettings, listenHTTP;
    import vibe.stream.operations : readAll;

    records.elsewhere = &readElsewhere;
    takingIn.aside = &waitAside;
    web.store.hasher = (string password, const ubyte[] salt) => async(&hashOnWorker, password, salt.idup).getResult().dup;
    auto settings = new HTTPServerSettings;
    settings.port = web.port;
    settings.bindAddresses = [address];
    settings.maxRequestSize = LONGEST_REQUEST; // each route sets its own limit
    settings.options = HTTPServerOption.none; // the server reads targets, cookies and bodies itself
    // POSIX keeps a port for a minute after its last connections, also from the server that takes over from this one.
    // On Windows the same option would let any program take a port that is in use.
    version (Posix) settings.options |= HTTPServerOption.reuseAddress;
    settings.serverString = null; // a server does not say what it is
    // What is not HTTP enough to be asked about here gets as little as anybody else who is not signed in.
    if (web.publicly)
        settings.errorPageHandler = (scope HTTPServerRequest, scope HTTPServerResponse res, scope HTTPServerErrorInfo) @safe {
            res.statusCode = 404;
            writeNothing(res);
        };
    return listenHTTP(settings, (scope HTTPServerRequest req, scope HTTPServerResponse res) @trusted {
        auto request = Request(httpMethodString(req.method), req.requestURI);
        foreach (name, value; req.headers.byKeyValue) request.headers[name.toLower] ~= value;
        request.address = req.clientAddress.toAddressString();
        request.gone = () @trusted => !res.connected;
        request.read = (size_t limit) {
            try return cast(string) req.bodyReader.readAll(limit);
            catch (Exception) throw new HeadcountError("Request too large");
        };
        auto reply = web.serve(request);
        res.statusCode = reply.status;
        foreach (name, value; reply.headers) res.headers[name] = value;
        if (reply.stream is null)
        {
            if (reply.type !is null && (reply.content.length || reply.status == 200)) res.writeBody(reply.content, reply.type);
            else writeNothing(res);
            return;
        }
        // An event stream: a heartbeat every three seconds for as long as the credential behind it holds.
        auto stream = reply.stream;
        scope (exit) stream.ended = true;
        try
        {
            res.contentType = reply.type;
            auto writer = res.bodyWriter;
            writer.write("event: ready\ndata: {}\n\n");
            writer.flush();
            for (size_t tick = 1;; tick++)
            {
                sleep(500.msecs);
                if (stream.ended || !res.connected) break;
                if (tick % 6 && !stream.news.length) continue;
                if (!stream.valid()) break;
                auto news = stream.news;
                stream.news = null;
                foreach (line; news) writer.write(line);
                if (!news.length) writer.write(": heartbeat\n\n");
                writer.flush();
            }
        }
        catch (Exception)
        {
            // The client went away, or the store could not be read: either way the stream is over.
        }
    });
}

// Whoever manages a company asks for access to another and grants it, signed in at a browser. Another server is answered only for a key.
unittest
{
    import std.file : mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import std.process : thisProcessID;

    import headcount.company : testCompany;
    import headcount.company.events : InboxOptions;
    import headcount.company.org : Hire;
    import headcount.forge.http : Answer, Ask;
    import headcount.pairs : By, give, Line, Party;
    import headcount.web.api : companyRoutes;

    import std.array : replicate;

    enum NO_PROOF = replicate("A", SIGNATURE_LENGTH); // it has the length of a signature, and is none
    const dir = buildPath(tempDir, "headcount-pairs-web-test-" ~ thisProcessID.to!string);
    mkdirRecurse(buildPath(dir, "app"));
    write(buildPath(dir, "app", "index.html"), "<p>app");
    scope (exit) rmdirRecurse(dir);
    auto main = testCompany(), other = testCompany();
    scope (exit)
    {
        main.db.close();
        other.db.close();
    }
    const here = main.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id, there = other.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    main.db.run("INSERT INTO company (singleton,id,name,home,owner_id) VALUES (1,'main','Main',?,?)", dir, here.value);
    other.db.run("INSERT INTO company (singleton,id,name,home,owner_id) VALUES (1,'other','Other',?,?)", dir, there.value);
    auto store = new SignIn(buildPath(dir, "auth.db"));
    scope (exit) store.close();
    store.hasher = (string password, const ubyte[] salt) {
        import std.digest.sha : sha256Of;

        return sha256Of(cast(const(ubyte)[]) password ~ salt).dup;
    };
    store.createUser(Registration("manu", Nullable!string.init, "Manu", "correct horse battery"), Nullable!(Grant[])([Grant(0, "main", here.value), Grant(0, "other", there.value)]));
    auto web = new Web(store, [Mount("main", "Main", main), Mount("other", "Other", other)], new WebFiles(dir));
    web.serverId = "s-9";
    web.routes = companyRoutes();
    auto pairs = new Pairs(buildPath(dir, "pairs.db"), web.serverId);
    scope (exit) pairs.close();
    pairs.party = (string uid) {
        foreach (m; web.mounts)
            if (m.company.uid == uid) return Party(web.serverId, uid, m.id, m.name);
        return Party.init;
    };
    pairs.address = "https://here.example";
    web.pairs = pairs;
    main.pairs = pairs;
    other.pairs = pairs;
    Json reply(Reply r) => parseJsonString(r.text);
    pairs.manages = (string uid, long staff) {
        auto c = uid == main.uid ? main : other;
        return c.org.canManage(c.org.staff(StaffId(staff))) && store.reached(uid == main.uid ? "main" : "other", staff);
    };
    pairs.told = (string uid, string request, string type, string line, bool asked) {
        (uid == main.uid ? main : other).events.access(request, type, line, asked);
        web.accessChanged(uid, request);
    };

    // Nobody signed in sees what access a company has; its manager does, signed in at a browser; the same person's access token does not.
    assert(web.serve(testRequest("GET", "/api/company/main/access")).status == 401);
    auto signedIn = web.serve(testRequest("POST", "/api/auth/login", null, `{"login":"manu","password":"correct horse battery"}`));
    const cookie = signedIn.headers["Set-Cookie"]["headcount_session=".length .. $].split(";")[0];
    auto none = reply(web.serve(testRequest("GET", "/api/company/main/access", cookie)));
    assert(none["server"] == "s-9" && none["company"] == main.uid && none["address"] == "https://here.example" && none["operations"][0] == "chat" && none["access"].length == 0);
    const token = reply(web.serve(testRequest("POST", "/api/auth/tokens", cookie, `{"label":"script","scope":"read_write"}`)))["token"].get!string;
    Request scripted(string method, string target, string body = null)
    {
        auto req = testRequest(method, target, null, body);
        req.headers.remove("origin");
        req.headers["authorization"] = ["Bearer " ~ token];
        return req;
    }

    enum CHAT = `"permissions":{"ours":["chat"],"theirs":["chat"]}`;
    const wanted = `{"to":{"company":"` ~ other.uid ~ `"},` ~ CHAT ~ `}`;
    assert(web.serve(scripted("GET", "/api/company/main/access")).status == 403);
    assert(reply(web.serve(scripted("POST", "/api/company/main/access/ask", wanted)))["error"] == "Interactive sign-in as a company manager required");

    // A page that the manager of the other company has open is told at once that something lies there, and their inbox says what.
    auto page = web.serve(testRequest("GET", "/api/company/other/events", cookie)).stream;
    auto asked = reply(web.serve(testRequest("POST", "/api/company/main/access/ask", cookie, wanted)));
    const request = asked["access"]["request"].get!string, one = `{"request":"` ~ request ~ `"}`;
    assert(request.length == 36 && asked["again"] == false && asked["access"]["state"] == "asked" && asked["access"]["missing"][0] == "grant" && asked["access"]["identity"] == "checked"
        && asked["access"]["asked_by"] == "manu" && asked["access"]["code"].type == Json.Type.null_ && asked["access"]["peer"]["title"] == "Other");
    assert(page.news == ["event: access.changed\ndata: " ~ one ~ "\n\n"]);
    const notice = other.events.inbox(there)[0].toJson;
    assert(notice["type"] == "access.asked" && notice["target"]["type"] == "access" && notice["target"]["id"] == request && notice["body"] == "Main asks for access to your company: chat.");
    assert(reply(web.serve(testRequest("POST", "/api/company/main/access/ask", cookie, wanted)))["again"] == true);
    // Every kind of thing that can be sent without saying anything is refused in words.
    foreach (what; ["ask", "check", "grant", "refuse", "withdraw", "end", "text", "open"])
        foreach (nothing; ["{}", "[]", `{"to":1,"request":2,"permissions":"chat"}`])
            assert(web.serve(testRequest("POST", "/api/company/other/access/" ~ what, cookie, nothing)).status == 400, what);

    // Whoever manages one company is nobody in the other: its access is not theirs to see, ask for, grant or end, however often they try.
    const hers = main.org.hire(Hire(handle: "mona", kind: StaffKind.human)).id;
    store.setGrant(store.createUser(Registration("mona", Nullable!string.init, "Mona", "correct horse battery")), "main", Nullable!long(hers.value));
    auto monaIn = web.serve(testRequest("POST", "/api/auth/login", null, `{"login":"mona","password":"correct horse battery"}`));
    const mona = monaIn.headers["Set-Cookie"]["headcount_session=".length .. $].split(";")[0];
    auto lies = reply(web.serve(testRequest("GET", "/api/company/other/access", cookie)))["access"][0];
    const granting = `{"request":"` ~ request ~ `","terms":"` ~ lies["terms"].get!string ~ `","name":"main"}`;
    foreach (attempt; 0 .. 2)
    {
        assert(web.serve(testRequest("GET", "/api/company/other/access", mona)).status == 404 && web.serve(testRequest("GET", "/api/company/other/access/" ~ request, mona)).status == 404);
        foreach (what; ["ask", "deliver", "check", "grant", "refuse", "withdraw", "end", "text", "open", "drop"])
        {
            assert(reply(web.serve(testRequest("POST", "/api/company/other/access/" ~ what, mona, granting)))["error"] == "Unknown company");
            assert(web.serve(scripted("POST", "/api/company/other/access/" ~ what, granting)).status == (what == "deliver" ? 400 : 403), what);
        }
        assert(reply(web.serve(testRequest("POST", "/api/company/main/access/grant", mona, granting)))["error"] == "Your company asked for this. The other one has to grant it.");
    }
    assert(reply(web.serve(scripted("POST", "/api/company/other/access/deliver", "{}")))["code"] == "not_member" && reply(web.serve(scripted("GET", "/api/company/main/access/" ~ request)))["code"] == "not_member");
    assert(lies["state"] == "asked" && lies["direction"] == "received" && lies["asked_by"].type == Json.Type.null_);
    // Granted with what was shown, and with nothing else.
    auto stale = reply(web.serve(testRequest("POST", "/api/company/other/access/grant", cookie, one)));
    assert(stale["ok"] == false && stale["code"] == "changed");
    auto made = reply(web.serve(testRequest("POST", "/api/company/other/access/grant", cookie, granting)))["access"];
    // Once somebody has answered it, no manager's inbox says any more that it waits for them.
    assert(!other.events.inbox(there).any!(n => n.access == request) && other.events.inbox(there, InboxOptions(include_read: true)).any!(n => n.access == request));
    assert(made["state"] == "active" && made["name"] == "main" && made["local"] == true && made["peer"]["id"] == "main" && made["granted_by"] == "manu" && made["missing"].length == 0);
    assert(reply(web.serve(testRequest("GET", "/api/company/main/access", cookie)))["access"][0]["state"] == "active" && main.events.inbox(here)[0].access == request);

    // Another server signs in as nobody and is answered only for a key; a sign-in is no key, and every refusal reads the same.
    foreach (ask; [testRequest("POST", "/api/peer/hello", null, one), testRequest("POST", "/api/peer/done", cookie, one), testRequest("POST", "/api/peer/exchange", null, "not json"),
            testRequest("POST", "/api/peer/nonsense", null, "{}"), testRequest("GET", "/api/peer/hello")])
    {
        ask.headers["x-headcount-proof"] = [NO_PROOF];
        auto refused = web.serve(ask);
        assert(refused.status == 403 && refused.text == PAIR_REFUSED && "X-Headcount-Proof" !in refused.headers);
    }

    // Either side's manager ends it.
    assert(reply(web.serve(testRequest("POST", "/api/company/other/access/end", cookie, one)))["access"]["state"] == "ended");
    assert(reply(web.serve(testRequest("GET", "/api/company/main/access", cookie)))["access"][0]["state"] == "ended");
    assert(reply(web.serve(testRequest("POST", "/api/company/other/access/grant", cookie, granting)))["code"] == "over");

    // A manager sees which companies the chats of theirs are with, by what IDs to pair with them and how much waits, and may give up what waits. Nobody else.
    const chat = main.db.insert("INSERT INTO conversations (title,kind,created_by,created_at,updated_at) VALUES ('Across','chat',?,'2026-12-29T00:00:00.000Z','2026-12-29T00:00:00.000Z')", here);
    main.db.run("INSERT INTO peer_chats (conversation_id,link,local_staff,peer_company,peer_staff,peer_handle,peer_server,peer_uid) VALUES (?,'link-1',?,'other',0,'manu','s-9',?)", chat, here, other.uid);
    main.db.run("INSERT INTO peer_chat_outbox (delivery,conversation_id,message_id,opening,urgent) VALUES ('d-1',?,NULL,1,0)", chat);
    auto withOther = reply(web.serve(testRequest("GET", "/api/company/main/access", cookie)))["chats"];
    assert(withOther.length == 1 && withOther[0].length == 8 && withOther[0]["certain"] == true && withOther[0]["name"] == "other" && withOther[0]["server"] == "s-9" && withOther[0]["company"] == other.uid
        && withOther[0]["paired"] == false && withOther[0]["chats"] == 1 && withOther[0]["waiting"] == 1 && withOther[0]["since"] == "2026-12-29T00:00:00.000Z");
    const giving = `{"name":"other","server":"s-9","company":"` ~ other.uid ~ `"}`;
    foreach (attempt; 0 .. 2)
    {
        assert(web.serve(scripted("POST", "/api/company/main/access/drop", giving)).status == 403);
        assert(reply(web.serve(testRequest("POST", "/api/company/other/access/drop", mona, giving)))["error"] == "Unknown company");
    }
    assert(reply(web.serve(testRequest("POST", "/api/company/main/access/drop", cookie, giving)))["dropped"] == 1);
    assert(reply(web.serve(testRequest("POST", "/api/company/main/access/drop", cookie, giving)))["dropped"] == 0);
    assert(reply(web.serve(testRequest("GET", "/api/company/main/access", cookie)))["chats"][0]["waiting"] == 0);

    // At a public address nobody is answered without a sign-in, but a server that shows its key is, from the first greeting to what goes over it.
    web.publicOrigin = "https://here.example";
    Reply asks(string method, string url, string body, const string[string] with_)
    {
        auto req = testRequest(method, url["https://here.example".length .. $], null, body);
        req.headers.remove("origin");
        req.headers["host"] = ["here.example"];
        foreach (name, value; with_) req.headers[name.toLower] = [value];
        return web.serve(req);
    }

    bool unheard(Reply r) => r.status == 404 && r.type is null && !r.content.length && !r.headers.length;
    auto line = new Line;
    line.instead = (Ask ask) {
        // The same from somebody without the key, with another, or asked in another way is met with silence.
        string[string] wrong = [PROOF: NO_PROOF], signed = [PROOF: NO_PROOF, "Authorization": "Bearer " ~ token];
        assert(unheard(asks("POST", ask.url, ask.body, null)) && unheard(asks("POST", ask.url, ask.body, wrong)) && unheard(asks("POST", ask.url, ask.body, signed))
            && unheard(asks("GET", ask.url, null, ask.headers)) && unheard(asks("POST", ask.url, ask.body ~ " ", ask.headers)));
        auto said = asks("POST", ask.url, ask.body, ask.headers);
        string[string] headers;
        foreach (name, value; said.headers) headers[name.toLower] = value;
        return Answer(said.status, headers, said.text);
    };
    auto distant = new Pairs(buildPath(dir, "distant.db"), "s-distant");
    scope (exit) distant.close();
    distant.wire = line;
    distant.manages = (string uid, long staff) => staff == here.value;
    distant.party = (string uid) => uid == "uid-distant" ? Party("s-distant", uid, "distant", "Distant") : Party.init;
    give(distant, "uid-distant", pairs, main.uid, By(here.value, "manu"), "main", "distant");
    distant.turn("uid-distant");
    string[] said;
    foreach (ask; line.asked) said ~= ask.url["https://here.example/api/peer/".length .. $];
    assert(said == ["hello", "prepare", "done", "hello", "exchange"]);
    assert(distant.list("uid-distant")[0].state == "active" && !distant.list("uid-distant")[0].trouble.length && pairs.list(main.uid)[$ - 1].missing.length == 0);
    // What another server reads of it there, signed in as somebody of that company, is the record, and whom it is about.
    web.publicOrigin = null;
    auto record = reply(web.serve(testRequest("GET", "/api/company/main/access/" ~ pairs.list(main.uid)[$ - 1].request, cookie)));
    assert(record.length == 3 && record["record"].get!string.length < 8192 && record["self"]["address"] == "https://here.example" && record["other"]["server"] == "s-distant"
        && record["other"]["address"].type == Json.Type.null_);
}

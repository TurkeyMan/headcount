/**
 * The web server: what a request is allowed to reach and what answers it. `Web.serve` turns a request into
 * a reply without touching a socket, so the whole of it runs in unit tests; `listen` binds it to vibe.d.
 *
 * A request passes these gates in order: a known origin, a credential, same-origin for anything a browser
 * could be tricked into sending, then the company it names and the person the user acts as there.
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
import headcount.company.founding : establish, Founding, unfounded;
import headcount.company.types : ChangedMeanwhile, HeadcountError, Staff, StaffId, StaffKind, StaffStatus;
import headcount.pairs : PAIR, PAIR_REFUSED, Pairs, PeerAnswer, PROOF;
import records = headcount.records;
import takingIn = headcount.company.imports;
import headcount.records : Records;
import headcount.service.update : Updates;
import headcount.web.files : staticPath, WebFile, WebFiles;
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

private enum AUTH_PAGE_POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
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
    string[2][] settings; /// what the server runs with, for its administrators: each a name and a value
    string serverId; /// what this server is known by for good, wherever it is reached
    string serverName; /// what its people call it; may be changed, and may be the same as another server's
    Pairs pairs; /// what other servers are answered from; null when no company here can be paired
    private Stream[] streams;
    private bool restarting;

    this(SignIn store, Mount[] mounts, WebFiles files, ushort port = 4780)
    {
        this.store = store;
        this.mounts = mounts;
        this.files = files;
        this.port = port;
        remember = rememberLifetime();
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

    private Reply answered(Request req)
    {
        bool credentialExchange;
        try
        {
            auto reply = route(req, credentialExchange);
            foreach (name, value; ["X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store"])
                if (name !in reply.headers) reply.headers[name] = value;
            return reply;
        }
        catch (SignInError e)
        {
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

    private static Reply page(int status, string body, string type = "text/html; charset=utf-8")
    {
        return Reply(status, type, cast(const(ubyte)[]) body);
    }

    private static Reply redirect(int status, string location)
    {
        auto reply = Reply(status);
        reply.headers["Location"] = location;
        return reply;
    }

    private static Reply missingFile() => json(404, refusal("Web page or asset unavailable. Check the Serve web directory."));
    private static Reply webFile(WebFile file) => Reply(200, file.type, file.content);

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

    private Reply route(Request req, out bool credentialExchange)
    {
        const origin = originOf(req);
        if (origin is null || !req.target.startsWith("/") || req.target.startsWith("//")) return json(400, refusal("Invalid request origin"));
        const mark = req.target.indexOf('?');
        const pathname = mark < 0 ? req.target : req.target[0 .. mark];
        const isApi = pathname == "/api" || pathname.startsWith("/api/");
        const webPath = isApi ? Nullable!string.init : staticPath(req.target);
        if (!isApi && webPath.isNull) return missingFile();

        string[string] cors;
        if (isApi)
        {
            cors["Vary"] = "Origin";
            if (req.has("origin"))
            {
                const source = req.header("origin");
                const allowed = allowedOrigins.canFind(source);
                if (!req.once("origin") || (source != origin && !allowed)) return json(403, refusal("Cross-origin request refused"));
                if (allowed)
                {
                    cors["Access-Control-Allow-Origin"] = source;
                    cors["Access-Control-Expose-Headers"] = "Retry-After";
                }
            }
        }
        auto reply = isApi && req.method == "OPTIONS" ? preflight(req) : answer(req, origin, pathname, isApi, webPath, credentialExchange);
        foreach (name, value; cors)
            if (name !in reply.headers) reply.headers[name] = value;
        return reply;
    }

    private Reply preflight(const Request req)
    {
        const method = req.header("access-control-request-method");
        const asked = req.header("access-control-request-headers").split(",").map!(h => h.strip.toLower).filter!(h => h.length).array;
        Reply reply;
        if (!req.has("origin") || !allowedOrigins.canFind(req.header("origin")) || !["GET", "HEAD", "POST"].canFind(method)
            || asked.any!(h => !["authorization", "content-type", "x-headcount-user"].canFind(h)))
            reply = json(403, refusal("Preflight refused"));
        else
        {
            reply = Reply(204);
            reply.headers["Access-Control-Allow-Methods"] = "GET, HEAD, POST";
            reply.headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type, X-Headcount-User";
        }
        reply.headers["Vary"] = "Origin, Access-Control-Request-Method, Access-Control-Request-Headers";
        return reply;
    }

    private Reply answer(Request req, string origin, string pathname, bool isApi, Nullable!string webPath, out bool credentialExchange)
    {
        // Another server signs in as nobody: it shows a key of its pair with each request, or is refused.
        if (pathname.startsWith("/api/peer/")) return peer(req, pathname["/api/peer/".length .. $]);
        const serverApi = pathname == "/api/serve" || pathname.startsWith("/api/serve/");
        credentialExchange = req.method == "POST" && (pathname == "/api/auth/login" || pathname == "/api/auth/refresh" || pathname == "/api/auth/setup");
        const hasAuthorization = req.has("authorization");
        auto actor = isApi ? caller(req, true) : browser(req, true);
        const viaToken = !actor.isNull && !actor.get.interactive;
        if (isApi && hasAuthorization && actor.isNull)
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

        // The root answers without a redirect even when signed out: a deployment probe relies on it.
        if (req.method == "GET" && (pathname == "/login" || (pathname == "/" && actor.isNull)))
        {
            auto file = files.file("login.html");
            if (file.isNull)
            {
                if (pathname != "/") return missingFile();
                auto note = Json.emptyObject;
                note["ok"] = true;
                note["web_ui"] = false;
                note["message"] = "Web sign-in page unavailable. Check the Serve web directory.";
                return json(200, note);
            }
            import std.array : replace;

            const first = store.hasUsers ? "" : "<p>Set up the first administrator from the Serve host with <code>headcount auth-bootstrap</code>.</p>";
            auto reply = page(200, (cast(string) file.get.content).replace("<!--bootstrap-->", first));
            reply.headers["Content-Security-Policy"] = AUTH_PAGE_POLICY;
            return reply;
        }
        if (actor.isNull && !credentialExchange)
        {
            if (isApi || req.method != "GET") return json(401, refusal("Sign in required"));
            import std.uri : encodeComponent;

            const company = pathname.matchFirst(ctRegex!`^/c/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}/?$`);
            return redirect(303, "/login" ~ (company.empty ? "" : "?next=" ~ encodeComponent(pathname.endsWith("/") ? pathname : pathname ~ "/")));
        }
        // A cookie rides along on requests a hostile page starts; anything that acts must come from our own pages.
        if ((!isApi || !hasAuthorization) && !credentialExchange && (serverApi || req.has("origin") || req.method == "POST")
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
        auto paged = pathname.matchFirst(ctRegex!`^/c/([a-zA-Z0-9._-]+)(/.*)?$`);
        const selected = !scoped.empty ? scoped[1] : !paged.empty ? paged[1] : null;
        auto chosen = selected is null ? mounts[0 .. 1] : mounts.filter!(m => m.id == selected).array;
        auto staff = chosen.length ? staffOf(who, chosen[0]) : Nullable!Staff.init;
        if ((selected !is null && (!chosen.length || staff.isNull)) || (pathname.startsWith("/api/company/") && scoped.empty) || (pathname.startsWith("/c/") && paged.empty))
            return json(404, refusal("Unknown company"));
        const path = scoped.empty ? pathname : "/api" ~ scoped[2];
        if (!scoped.empty && (path == "/api" || !path.matchFirst(ctRegex!`^/api/(?:companies|company-registry|auth|serve)(?:/|$)`).empty))
            return json(404, refusal("Not found"));
        if (path == "/companies" || path.startsWith("/companies/")) return json(404, refusal("Not found"));

        if ((req.method == "GET" || req.method == "HEAD") && !webPath.isNull)
            return clientPage(who, pathname, webPath.get, paged.empty ? null : paged[1], !paged.empty && paged[2].length > 0, !staff.isNull);
        if (staff.isNull) return json(404, refusal("Unknown company"));
        if (req.method == "GET" && path == "/api/events") return events(req, who, chosen[0], staff.get.id);
        return companyRoute(req, method, path, who, chosen[0], staff.get.id);
    }

    // The client's pages and assets. Every company URL serves the same app; it reads its company from the address.
    private Reply clientPage(const Principal who, string pathname, string webPath, string company, bool beyondRoot, bool member)
    {
        if (pathname == "/account")
        {
            auto file = files.file("serve-users.html");
            if (file.isNull) return missingFile();
            auto reply = webFile(file.get);
            reply.headers["Content-Security-Policy"] = AUTH_PAGE_POLICY;
            return reply;
        }
        import std.array : join;

        const name = company is null ? webPath : webPath.split("/")[2 .. $].join("/");
        if (name == "assets" || name.startsWith("assets/") || !name.matchFirst(ctRegex!`\.[^/]+$`).empty)
        {
            // The sign-in and account pages are served only through their own routes.
            if (!name.matchFirst(ctRegex!(`(?:^|/)(?:login|serve-users)\.html$`, "i")).empty || (!member && name.toLower.endsWith(".html"))) return missingFile();
            auto file = files.file(name);
            return file.isNull ? missingFile() : webFile(file.get);
        }
        if (company !is null && !beyondRoot) return redirect(308, "/c/" ~ company ~ "/");
        if (!member)
        {
            auto first = visible(who);
            if (first.length) return redirect(303, "/c/" ~ first[0].id ~ "/");
            return page(403, `<!doctype html><meta charset="utf-8"><title>Company access</title><p>No company access. Ask a Serve administrator for a grant.</p><p><a href="/account">Account settings</a></p>`);
        }
        auto file = files.file("index.html");
        return file.isNull ? missingFile() : webFile(file.get);
    }

    // What another server asks for a company it is paired with. Whatever is wrong, the refusal is the same.
    private Reply peer(Request req, string what)
    {
        // Much is read only from a server that has just shown its key; from anyone else, a few lines.
        enum SHORT = 16 * 1024, LONGEST = 4 * 1024 * 1024;
        auto said = PeerAnswer(403, PAIR_REFUSED);
        if (pairs !is null && req.method == "POST" && req.read !is null && req.header(PROOF.toLower).length == 64)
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

    // Whether this caller may set the server up: it is new, and only somebody at this machine can have started it.
    private bool canSetUp(const Request req, string origin)
    {
        return atThisMachine(req, origin) && mounts.length == 1 && !store.hasUsers && mounts[0].company.unfounded;
    }

    private static bool atThisMachine(const Request req, string origin)
    {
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
            const person = mounts[0].company.establish(Founding(company, founder.username, founder.display_name));
            mounts[0] = Mount(mounts[0].company.context.id, company.strip, mounts[0].company);
            grants[0] = Grant(0, mounts[0].id, person.value);
        });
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
            if (credentials.mode == SignInMode.cookie && req.header("origin") != origin) throw new SignInError("Cross-origin request refused", 403);
            if (setup)
            {
                if (!atThisMachine(req, origin)) throw new SignInError("A new server is set up from the machine it runs on.", 403);
                if (!canSetUp(req, origin)) throw new SignInError(ALREADY_SET_UP, 409);
                if (credentials.remember && remember == Duration.zero) throw new SignInError("Remember me is disabled", 403);
                setUp(field!string(input, "company"), Registration(login, Nullable!string.init, field!string(input, "name"), password));
            }
            auto issued = store.signIn(credentials, req.header("user-agent"), req.address, remember);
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
            auto issued = store.refresh(field!string(strict(body(req, 16_384), "refresh_token"), "refresh_token"));
            sweep();
            if (issued.isNull) throw new SignInError("Invalid refresh credential", 401);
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
        case "/api/serve/update", "/api/serve/update/check", "/api/serve/update/install", "/api/serve/update/upload", "/api/serve/update/back":
            return updateRoute(req, method, path["/api/serve/update".length .. $]);
        case "/api/serve/settings":
            Json[] rows;
            foreach (s; settings) rows ~= Json(["key": Json(s[0]), "observed": Json(s[1])]);
            return json(200, Json(["rows": Json(rows)]));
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
        streams ~= stream;
        auto reply = Reply(200, "text/event-stream; charset=utf-8");
        reply.headers["X-Accel-Buffering"] = "no";
        reply.stream = stream;
        return reply;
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
    import headcount.db : DB;

    const dir = buildPath(realPath(tempDir), "headcount-setup-test-" ~ thisProcessID.to!string);
    scope (exit) if (exists(dir)) rmdirRecurse(dir);
    mkdirRecurse(dir);
    write(buildPath(dir, "index.html"), "<p>app");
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

    const answer = reply(web.serve(ask("correct horse battery", "ada", `,"mode":"token","remember":true`)));
    assert(answer["token"].get!string.startsWith("hc_sess_") && answer["refresh_token"].type == Json.Type.string);
    auto mine = testRequest("GET", "/api/companies");
    mine.headers["authorization"] = ["Bearer " ~ answer["token"].get!string];
    const list = reply(web.serve(mine))["companies"];
    assert(list.length == 1 && list[0]["id"] == "acme-ltd" && list[0]["name"] == "Acme Ltd" && list[0]["uid"].get!string.length == 36);
    assert(answer["server_id"] == "s-1" && reply(web.serve(mine))["companies"][0]["uid"] == list[0]["uid"]);
    assert(store.users.length == 1 && store.users[0].is_server_admin);
    assert(status["setup"] == false && status["bootstrapped"] == true && web.serve(ask()).status == 409);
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
    mkdirRecurse(buildPath(dir, "assets"));
    scope (exit) rmdirRecurse(dir);
    write(buildPath(dir, "index.html"), "<p>app");
    write(buildPath(dir, "login.html"), "<p>sign in<!--bootstrap-->");
    write(buildPath(dir, "serve-users.html"), "<p>account");
    write(buildPath(dir, "assets", "app.js"), "1");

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

    // Signed out: the sign-in page, a note to bootstrap, and nothing else.
    auto front = web.serve(testRequest("GET", "/"));
    assert(front.status == 200 && front.text == "<p>sign in<p>Set up the first administrator from the Serve host with <code>headcount auth-bootstrap</code>.</p>"
        && front.headers["Content-Security-Policy"].length && front.headers["X-Frame-Options"] == "DENY");
    assert(reply(web.serve(testRequest("GET", "/api/auth/status")))["bootstrapped"] == false);
    assert(web.serve(testRequest("GET", "/api/companies")).status == 401);
    auto toCompany = web.serve(testRequest("GET", "/c/main"));
    assert(toCompany.status == 303 && toCompany.headers["Location"] == "/login?next=%2Fc%2Fmain%2F");
    assert(web.serve(testRequest("GET", "/assets/app.js")).status == 303);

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

    // Signed in: companies, pages, assets, and the company's API by either address.
    assert(reply(web.serve(testRequest("GET", "/api/companies", cookie)))["companies"][0]["name"] == "Main");
    assert(web.serve(testRequest("GET", "/", cookie)).text == "<p>app" && web.serve(testRequest("GET", "/c/main/", cookie)).text == "<p>app");
    assert(web.serve(testRequest("GET", "/c/main", cookie)).headers["Location"] == "/c/main/");
    assert(web.serve(testRequest("GET", "/c/main/assets/app.js", cookie)).type == "text/javascript; charset=utf-8");
    assert(web.serve(testRequest("GET", "/login.html", cookie)).status == 404 && web.serve(testRequest("GET", "/account", cookie)).text == "<p>account");
    assert(web.serve(testRequest("GET", "/c/other/", cookie)).status == 404 && web.serve(testRequest("GET", "/api/company/other/whoami", cookie)).status == 404);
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
    web.settings = [["Serve home", "D:\\serve"]];
    assert(web.serve(testRequest("POST", "/api/serve/status", bobCookie, "{}")).status == 403);
    assert(control("status")["paused"].type == Json.Type.null_ && control("status")["restart_requested"] == false && control("settings")["rows"][0]["observed"] == "D:\\serve");
    assert(control("pause", `{"paused":true}`)["paused"]["paused_by"] == "manu" && !company.sessions.hold.isNull);
    assert(control("pause", `{"paused":false}`)["paused"].type == Json.Type.null_ && company.sessions.hold.isNull);
    assert(control("restart", `{"dry_run":true}`)["requested"] == false && !host.asked);
    assert(control("restart", `{"dry_run":false}`)["requested"] == true && host.asked && control("status")["restart_requested"] == true);
    assert(web.serve(testRequest("GET", "/", bobCookie)).status == 403 && web.serve(testRequest("GET", "/api/whoami", bobCookie)).status == 404);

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
}

private string repeat(string s, size_t n)
{
    import std.array : replicate;

    return replicate(s, n);
}

// A long record, read on a worker thread while the request that asked waits without holding the server's.
private bool warmOnWorker(shared(Records) records, long session, size_t entries) @trusted nothrow
{
    try (cast() records).warm(session, entries);
    catch (Exception) {}
    return true;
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
    import vibe.http.server : HTTPServerOption, HTTPServerRequest, HTTPServerResponse, HTTPServerSettings, listenHTTP;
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
    settings.serverString = "Headcount";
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
            if (reply.content.length || reply.status == 200) res.writeBody(reply.content, reply.type);
            else res.writeVoidBody();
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
                if (tick % 6) continue;
                if (!stream.valid()) break;
                writer.write(": heartbeat\n\n");
                writer.flush();
            }
        }
        catch (Exception)
        {
            // The client went away, or the store could not be read: either way the stream is over.
        }
    });
}

// Whoever manages a company pairs it with another, signed in at a browser. Another server is answered only for a key.
unittest
{
    import std.file : mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import std.process : thisProcessID;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.pairs : Party;
    import headcount.web.api : companyRoutes;

    const dir = buildPath(tempDir, "headcount-pairs-web-test-" ~ thisProcessID.to!string);
    mkdirRecurse(dir);
    write(buildPath(dir, "index.html"), "<p>app");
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

    // Nobody signed in sees a company's pairs; its manager does, signed in at a browser; the same person's access token does not.
    assert(web.serve(testRequest("GET", "/api/company/main/pairs")).status == 401);
    auto signedIn = web.serve(testRequest("POST", "/api/auth/login", null, `{"login":"manu","password":"correct horse battery"}`));
    const cookie = signedIn.headers["Set-Cookie"]["headcount_session=".length .. $].split(";")[0];
    auto none = reply(web.serve(testRequest("GET", "/api/company/main/pairs", cookie)));
    assert(none["server"] == "s-9" && none["company"] == main.uid && none["operations"][0] == "chat" && none["pairs"].length == 0);
    const token = reply(web.serve(testRequest("POST", "/api/auth/tokens", cookie, `{"label":"script","scope":"read_write"}`)))["token"].get!string;
    Request scripted(string method, string target, string body = null)
    {
        auto req = testRequest(method, target, null, body);
        req.headers.remove("origin");
        req.headers["authorization"] = ["Bearer " ~ token];
        return req;
    }

    const wanted = `{"company":"` ~ other.uid ~ `"}`;
    assert(web.serve(scripted("GET", "/api/company/main/pairs")).status == 403);
    assert(reply(web.serve(scripted("POST", "/api/company/main/pairs/invite", wanted)))["error"] == "Interactive sign-in as a company manager required");

    // An invitation is for the company it names, and is taken up by whoever manages that one.
    auto invited = reply(web.serve(testRequest("POST", "/api/company/main/pairs/invite", cookie, wanted)));
    const invitation = invited["invitation"].get!string;
    assert(invitation.startsWith("hc_pair_") && invited["pair"].get!string.length == 36 && invited["until"].type == Json.Type.string);
    const taken = `{"invitation":"` ~ invitation ~ `","name":"main"}`;
    assert(reply(web.serve(testRequest("POST", "/api/company/main/pairs/accept", cookie, taken)))["error"] == "This invitation is for another company.");
    assert(web.serve(scripted("POST", "/api/company/other/pairs/accept", taken)).status == 403);
    // Whoever manages the company it is for can see what it says before taking it up. It holds no secret, and an access token is not shown it.
    auto glance = reply(web.serve(testRequest("POST", "/api/company/other/pairs/read", cookie, taken)))["invitation"];
    assert(glance.length == 6 && glance["pair"] == invited["pair"] && glance["from"]["company"] == main.uid && glance["from"]["id"] == "main" && glance["from"]["title"] == "Main"
        && glance["local"] == true && glance["until"] == invited["until"] && glance["operations"][0] == "chat");
    assert(web.serve(scripted("POST", "/api/company/other/pairs/read", taken)).status == 403
        && reply(web.serve(testRequest("GET", "/api/company/other/pairs", cookie)))["pairs"].length == 0);
    // Whoever manages one company is nobody in the other: its pairs are not theirs to see, make, take up, confirm or end, however often they try.
    const hers = main.org.hire(Hire(handle: "mona", kind: StaffKind.human)).id;
    store.setGrant(store.createUser(Registration("mona", Nullable!string.init, "Mona", "correct horse battery")), "main", Nullable!long(hers.value));
    auto monaIn = web.serve(testRequest("POST", "/api/auth/login", null, `{"login":"mona","password":"correct horse battery"}`));
    const mona = monaIn.headers["Set-Cookie"]["headcount_session=".length .. $].split(";")[0];
    foreach (attempt; 0 .. 2)
    {
        assert(web.serve(testRequest("GET", "/api/company/other/pairs", mona)).status == 404);
        foreach (what; ["invite", "read", "accept", "confirm", "end"])
            assert(reply(web.serve(testRequest("POST", "/api/company/other/pairs/" ~ what, mona, taken)))["error"] == "Unknown company");
        assert(reply(web.serve(testRequest("POST", "/api/company/main/pairs/accept", mona, taken)))["error"] == "This invitation is for another company.");
    }
    assert(reply(web.serve(testRequest("GET", "/api/company/other/pairs", cookie)))["pairs"].length == 0);
    auto made = reply(web.serve(testRequest("POST", "/api/company/other/pairs/accept", cookie, taken)))["pair"];
    assert(made["state"] == "active" && made["name"] == "main" && made["local"] == true && made["peer"]["id"] == "main" && made["peer"]["company"] == main.uid);
    // What a manager is shown of a pair holds no key.
    auto shown = web.serve(testRequest("GET", "/api/company/main/pairs", cookie));
    assert(reply(shown)["pairs"][0]["state"] == "active" && reply(shown)["pairs"][0]["name"] == "other" && reply(shown)["pairs"][0].length == 13
        && reply(shown)["pairs"][0]["code"].type == Json.Type.null_ && reply(shown)["pairs"][0]["address"].type == Json.Type.null_);
    // Two companies of one server are known to it, and need no confirming; nor can an access token confirm anything.
    const ending = `{"pair":"` ~ invited["pair"].get!string ~ `"}`;
    assert(reply(web.serve(testRequest("POST", "/api/company/main/pairs/confirm", cookie, ending)))["error"] == "No acceptance of that pair waits to be confirmed here.");
    assert(web.serve(scripted("POST", "/api/company/main/pairs/confirm", ending)).status == 403);
    // Once they are a pair it is no different: tried again by an access token, or by the other company's manager, it is refused as before.
    assert(web.serve(scripted("POST", "/api/company/other/pairs/accept", taken)).status == 403);
    assert(reply(web.serve(testRequest("POST", "/api/company/other/pairs/end", mona, ending)))["error"] == "Unknown company");
    assert(reply(web.serve(testRequest("GET", "/api/company/main/pairs", cookie)))["pairs"][0]["state"] == "active");

    // Another server signs in as nobody and is answered only for a key; a sign-in is no key, and every refusal reads the same.
    foreach (asked; [testRequest("POST", "/api/peer/hello", null, `{"pair":"` ~ invited["pair"].get!string ~ `","word":"x"}`),
            testRequest("POST", "/api/peer/accept", cookie, `{"pair":"` ~ invited["pair"].get!string ~ `"}`), testRequest("POST", "/api/peer/exchange", null, "not json"),
            testRequest("POST", "/api/peer/nonsense", null, "{}"), testRequest("GET", "/api/peer/hello")])
    {
        asked.headers["x-headcount-proof"] = ["00000000000000000000000000000000000000000000000000000000000000ff"];
        auto refused = web.serve(asked);
        assert(refused.status == 403 && refused.text == PAIR_REFUSED && "X-Headcount-Proof" !in refused.headers);
    }

    // Either side's manager ends it.
    assert(web.serve(scripted("POST", "/api/company/other/pairs/end", ending)).status == 403);
    assert(reply(web.serve(testRequest("POST", "/api/company/other/pairs/end", cookie, ending)))["pair"]["state"] == "ended");
    assert(reply(web.serve(testRequest("GET", "/api/company/main/pairs", cookie)))["pairs"][0]["state"] == "ended");

    // A pair with a company of another server is made, and confirmed, by the same people and nobody else: that is settled here, before anything is sent anywhere.
    const far = `{"server":"s-far","company":"uid-far","name":"far"}`;
    assert(web.serve(scripted("POST", "/api/company/main/pairs/invite", far)).status == 403);
    assert(reply(web.serve(testRequest("POST", "/api/company/other/pairs/invite", mona, far)))["error"] == "Unknown company");
    auto farther = reply(web.serve(testRequest("POST", "/api/company/main/pairs/invite", mona, far)));
    assert(farther["invitation"].get!string.startsWith("hc_pair_"));
    const confirming = `{"pair":"` ~ farther["pair"].get!string ~ `","code":"AAAA-BBBB-CCCC"}`;
    foreach (attempt; 0 .. 2)
    {
        assert(web.serve(scripted("POST", "/api/company/main/pairs/confirm", confirming)).status == 403);
        assert(reply(web.serve(testRequest("POST", "/api/company/other/pairs/confirm", mona, confirming)))["error"] == "Unknown company");
        assert(reply(web.serve(testRequest("POST", "/api/company/main/pairs/confirm", mona, confirming)))["error"] == "No acceptance of that pair waits to be confirmed here.");
    }

    // A manager sees which companies the chats of theirs are with, by what IDs to pair with them and how much waits, and may give up what waits. Nobody else.
    const chat = main.db.insert("INSERT INTO conversations (title,kind,created_by,created_at,updated_at) VALUES ('Across','chat',?,'2026-12-29T00:00:00.000Z','2026-12-29T00:00:00.000Z')", here);
    main.db.run("INSERT INTO peer_chats (conversation_id,link,local_staff,peer_company,peer_staff,peer_handle,peer_server,peer_uid) VALUES (?,'link-1',?,'other',0,'manu','s-9',?)", chat, here, other.uid);
    main.db.run("INSERT INTO peer_chat_outbox (delivery,conversation_id,message_id,opening,urgent) VALUES ('d-1',?,NULL,1,0)", chat);
    auto withOther = reply(web.serve(testRequest("GET", "/api/company/main/pairs", cookie)))["chats"];
    assert(withOther.length == 1 && withOther[0].length == 8 && withOther[0]["certain"] == true && withOther[0]["name"] == "other" && withOther[0]["server"] == "s-9" && withOther[0]["company"] == other.uid
        && withOther[0]["paired"] == false && withOther[0]["chats"] == 1 && withOther[0]["waiting"] == 1 && withOther[0]["since"] == "2026-12-29T00:00:00.000Z");
    const giving = `{"name":"other","server":"s-9","company":"` ~ other.uid ~ `"}`;
    foreach (attempt; 0 .. 2)
    {
        assert(web.serve(scripted("POST", "/api/company/main/pairs/drop", giving)).status == 403);
        assert(reply(web.serve(testRequest("POST", "/api/company/other/pairs/drop", mona, giving)))["error"] == "Unknown company");
    }
    assert(reply(web.serve(testRequest("POST", "/api/company/main/pairs/drop", cookie, giving)))["dropped"] == 1);
    assert(reply(web.serve(testRequest("POST", "/api/company/main/pairs/drop", cookie, giving)))["dropped"] == 0);
    assert(reply(web.serve(testRequest("GET", "/api/company/main/pairs", cookie)))["chats"][0]["waiting"] == 0);
}

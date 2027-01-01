/**
 * The web client's files. The server carries no client of its own: it serves the files of a directory it is
 * pointed at, and without one every page and asset is absent.
 */
module headcount.web.files;

import std.algorithm : all, canFind, map;
import std.array : array, join, split;
import std.regex : ctRegex, matchFirst;
import std.string : endsWith, startsWith, toLower;
import std.typecons : Nullable;

private immutable string[string] MIME;

shared static this()
{
    MIME = [
        ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8",
        ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
        ".webp": "image/webp", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".wasm": "application/wasm",
    ];
}

// One path component that names an ordinary file or folder on every platform: no hidden names, no trailing dot
// or space, no reserved characters, no Windows device names or alternate streams.
private bool safeSegment(string segment)
{
    return segment.length && !segment.startsWith(".") && !segment.endsWith(".") && !segment.endsWith(" ")
        && segment.matchFirst(ctRegex!`[<>:"/\\|?*%\x00-\x1f\x7f]`).empty
        && segment.matchFirst(ctRegex!(`^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)`, "i")).empty;
}

/**
 * The file path a request target names, from the target exactly as it was sent: before anything can
 * normalise dot segments or backslashes away. Empty for the root; null when it is not a plain path.
 */
Nullable!string staticPath(string target)
{
    import std.string : indexOf;
    import std.uri : decodeComponent;

    const query = target.indexOf('?');
    auto raw = (query < 0 ? target : target[0 .. query])[1 .. $];
    if (raw.canFind('#')) return Nullable!string.init;
    if (!raw.length) return Nullable!string("");
    if (raw.endsWith("/")) raw = raw[0 .. $ - 1];
    string[] parts;
    foreach (part; raw.split("/"))
    {
        try parts ~= decodeComponent(part);
        catch (Exception) return Nullable!string.init;
    }
    return parts.all!safeSegment ? Nullable!string(parts.join("/")) : Nullable!string.init;
}

/// What a plain web server says.
struct Page
{
    int status;
    WebFile file; /// nothing but with status 200
    string tag; /// changes when the file does
    string location; /// where to ask instead, with status 302 or 308
}

/**
 * Answer as a plain web server that has only these files. They are the same for everybody and hold no secrets: the client asks
 * its server for those. Which server that is, it learns from a file of its own, or with `server` null it is the one that gave it
 * the page. `known` is the tag of what the browser has already.
 */
Page page(WebFiles files, string server, string method, string target, string known)
{
    import std.digest : LetterCase, toHexString;
    import std.digest.sha : sha256Of;
    import std.string : indexOf;
    import vibe.data.json : Json;

    if (method != "GET" && method != "HEAD") return Page(405);
    if (!target.startsWith("/")) return Page(404);
    const path = staticPath(target);
    if (path.isNull || path.get == "api" || path.get.startsWith("api/")) return Page(404); // the API is not a file
    string name = path.get;
    if (name == "app")
    {
        // At an address that ends in a slash: what the page names is beside it.
        const mark = target.indexOf('?');
        const address = mark < 0 ? target : target[0 .. mark];
        if (!address.endsWith("/")) return Page(308, WebFile.init, null, address ~ "/");
        name = "app/index.html";
    }
    else if (const way = entrance(name)) return Page(302, WebFile.init, null, way);
    auto file = server !is null && name == "app/server.json" ? Nullable!WebFile(WebFile(cast(immutable(ubyte)[]) Json(["address": Json(server)]).toString, MIME[".json"])) : files.file(name);
    if (file.isNull) return Page(404);
    const tag = `"` ~ sha256Of(file.get.content)[0 .. 12].toHexString!(LetterCase.lower).idup ~ `"`;
    return tag == known ? Page(304, WebFile.init, tag) : Page(200, file.get, tag);
}

// Where an address leads that names no file: to the client. So do the pages of the client before this one, which kept its place
// after a #. A browser carries that along when the new address has no # of its own, and `was` tells the client how to read it.
private string entrance(string path)
{
    auto company = path.matchFirst(ctRegex!`^c/([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})(?:/|$)`);
    if (!company.empty) return "/app/?was=/c/" ~ company[1] ~ "/";
    if (!path.length || path == "index.html") return "/app/?was=/";
    const parts = path.split("/");
    const isFile = parts.length && parts[$ - 1].canFind('.') && !(parts.length == 1 && path.toLower.endsWith(".html"));
    return isFile ? null : "/app/#/";
}

struct WebFile
{
    immutable(ubyte)[] content;
    string type;
}

final class WebFiles
{
    immutable string directory; /// null when no client is served

    this(string configured = null)
    {
        import std.path : absolutePath, buildNormalizedPath;
        import std.string : strip;

        if (configured is null) return;
        if (!configured.strip.length) throw new Exception("Use a nonempty directory for --web-dir or HARNESS_WEB_DIR.");
        directory = buildNormalizedPath(absolutePath(configured));
        if (file("app/index.html").isNull) throw new Exception("Web directory must contain a readable app/index.html: " ~ directory);
    }

    // A file under the root, resolved through links, that is still inside it. `missing` tells an absent file
    // from one that exists but may not be served.
    private static Nullable!string find(string root, string name, out bool missing)
    {
        import std.file : exists, isFile;
        import std.path : buildPath, dirSeparator, isAbsolute, relativePath;
        import headcount.company.context : realPath;

        const path = buildPath(root, name);
        if (!path.exists)
        {
            missing = true;
            return Nullable!string.init;
        }
        try
        {
            const actual = realPath(path), within = relativePath(actual, root);
            if (!within.length || within.isAbsolute || !within.split(dirSeparator).all!safeSegment || !actual.isFile) return Nullable!string.init;
            return Nullable!string(actual);
        }
        catch (Exception) return Nullable!string.init;
    }

    /// A file of the client by its path below the directory; null when absent, of an unknown type, or outside it.
    Nullable!WebFile file(string name)
    {
        import std.file : read;
        import std.path : extension;
        import headcount.company.context : realPath;

        const type = extension(name).toLower in MIME;
        if (directory is null || type is null || !name.split("/").all!safeSegment) return Nullable!WebFile.init;
        try
        {
            const root = realPath(directory);
            bool missing;
            auto found = find(root, name, missing);
            // A build may put assets beside the pages; only look there when the nested file is absent.
            if (missing && name.startsWith("assets/")) found = find(root, name["assets/".length .. $], missing);
            return found.isNull ? Nullable!WebFile.init : Nullable!WebFile(WebFile(cast(immutable(ubyte)[]) read(found.get), *type));
        }
        catch (Exception) return Nullable!WebFile.init;
    }
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;

    assert(staticPath("/").get == "" && staticPath("/c/main/").get == "c/main" && staticPath("/assets/app.js?v=1").get == "assets/app.js");
    assert(staticPath("/a%20b/c.css").get == "a b/c.css");
    foreach (bad; ["/../x", "/a/./b", "/.env", "/a%2Fb", "/a\\b", "/con.html", "/NUL", "/a.html.", "/a:b", "/a#b", "/%zz", "/a//b", "/lpt1 .txt"])
        assert(staticPath(bad).isNull, bad);

    assert(new WebFiles().file("app/index.html").isNull);
    const dir = buildPath(tempDir, "headcount-webfiles-test");
    mkdirRecurse(buildPath(dir, "assets"));
    mkdirRecurse(buildPath(dir, "app"));
    scope (exit) rmdirRecurse(dir);
    assert(collectExceptionMsg(new WebFiles(" ")) == "Use a nonempty directory for --web-dir or HARNESS_WEB_DIR.");
    assert(collectExceptionMsg(new WebFiles(dir)) == "Web directory must contain a readable app/index.html: " ~ dir);
    write(buildPath(dir, "app", "index.html"), "<p>hi");
    write(buildPath(dir, "assets", "app.js"), "1");
    write(buildPath(dir, "flat.css"), "b{}");
    write(buildPath(dir, "notes.txt"), "x");
    auto files = new WebFiles(dir);
    assert(files.file("app/index.html").get == WebFile(cast(immutable(ubyte)[]) "<p>hi", "text/html; charset=utf-8"));
    assert(files.file("assets/app.js").get.type == "text/javascript; charset=utf-8");
    assert(files.file("assets/flat.css").get.content == "b{}"); // found beside the pages
    // As a web server of its own: the client and its files, the way to it from every other address, and nothing else.
    enum SERVER = "https://api.example";
    const app = files.page(SERVER, "GET", "/app/", null);
    assert(app.status == 200 && cast(string) app.file.content == "<p>hi" && files.page(SERVER, "GET", "/app/?x=1", null) == app && files.page(SERVER, "HEAD", "/app/index.html?x=1", null) == app);
    assert(files.page(SERVER, "GET", "/app/", app.tag) == Page(304, WebFile.init, app.tag) && files.page(SERVER, "GET", "/assets/app.js", app.tag).status == 200);
    assert(files.page(SERVER, "GET", "/app?x=1", null) == Page(308, WebFile.init, null, "/app/"));
    foreach (no; ["/missing.js", "/notes.txt", "/app/missing.html", "/../index.html", "/.env", "//x", "*", "", "http://x/index.html", "/api", "/api/auth/me", "/%61pi/auth/me", "/c/%0d%0ax/"])
        assert(files.page(SERVER, "GET", no, null) == Page(404), no);
    // The client before this one may still be there. Its addresses lead to this one, which is told what they were where they may have kept a place after the #.
    foreach (name; ["index.html", "login.html", "serve-users.html"]) write(buildPath(dir, name), "<p>old");
    foreach (way; ["/", "/?x=1", "/?was=/c/other/", "/index.html"]) assert(files.page(SERVER, "GET", way, null) == Page(302, WebFile.init, null, "/app/?was=/"), way);
    foreach (way; ["/login", "/login?next=%2Fc%2Fmain%2F", "/account", "/login.html", "/serve-users.html", "/c", "/c/", "/c/a%20b", "/c/a%26b/", "/c/a%23b/", "/app/c/main", "/anything"])
        assert(files.page(SERVER, "GET", way, null) == Page(302, WebFile.init, null, "/app/#/"), way);
    foreach (way; ["/c/my.co-1", "/c/my.co-1/", "/c/my.co-1/?x=1", "/c/my.co-1/?was=/c/other/", "/c/my.co-1/assets/app.js"])
        assert(files.page(SERVER, "GET", way, null) == Page(302, WebFile.init, null, "/app/?was=/c/my.co-1/"), way);
    assert(cast(string) files.page(SERVER, "GET", "/app/server.json", null).file.content == `{"address":"https://api.example"}` && files.page(null, "GET", "/app/server.json", null) == Page(404));
    foreach (method; ["POST", "PUT", "DELETE", "OPTIONS"]) assert(files.page(SERVER, method, "/", null) == Page(405));

    assert(files.file("notes.txt").isNull && files.file("missing.html").isNull && files.file("../index.html").isNull && files.file("assets/../app/index.html").isNull);
}

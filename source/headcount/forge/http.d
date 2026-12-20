/**
 * The requests a forge's API is asked over HTTPS, and what comes back.
 *
 * A forge backend builds an `Ask` and reads an `Answer`; what carries them is a `Wire`. The one that goes to
 * the network waits for the answer, so whoever calls it is on a thread that may wait. Tests put a wire of
 * their own in its place and no test touches the network.
 */
module headcount.forge.http;

import core.time : Duration, seconds;

import headcount.forge : ForgeError;

/// One request.
struct Ask
{
    string method = "GET";
    string url;
    string[string] headers;
    string body; /// sent when not empty
    Duration timeout = 8.seconds;
    size_t limit = 2 * 1024 * 1024; /// the longest answer taken; a longer one is refused
}

/// What came back. Header names are in lower case.
struct Answer
{
    int status;
    string[string] headers;
    string body;

    string header(string name) const => headers.get(name, null);
}

/// What carries a request to a forge. Throws `ForgeError` when no answer came.
interface Wire
{
    Answer send(Ask ask);
}

/// The network.
final class Network : Wire
{
    Answer send(Ask ask)
    {
        import std.string : toLower;
        import std.uni : toUpper;
        import vibe.http.client : HTTPClientSettings, requestHTTP;
        import vibe.http.common : httpMethodFromString;
        import vibe.stream.operations : readAll;

        Answer answer;
        auto settings = new HTTPClientSettings;
        settings.connectTimeout = ask.timeout;
        settings.readTimeout = ask.timeout;
        try
        {
            requestHTTP(ask.url, (scope req) {
                req.method = httpMethodFromString(ask.method.toUpper);
                foreach (name, value; ask.headers) req.headers[name] = value;
                if (ask.body.length) req.writeBody(cast(const(ubyte)[]) ask.body);
            }, (scope res) {
                answer.status = res.statusCode;
                foreach (name, value; res.headers.byKeyValue) answer.headers[name.toLower] = value;
                // A redirect is not followed: an answer comes from where it was asked for, or not at all.
                answer.body = cast(string) res.bodyReader.readAll(ask.limit);
            }, settings);
        }
        catch (Exception e)
        {
            throw new ForgeError("no answer from " ~ hostOf(ask.url) ~ ": " ~ e.msg);
        }
        return answer;
    }
}

/// The host a link names, for saying where a request went without saying what it asked.
string hostOf(string url)
{
    import std.string : indexOf;

    const start = url.indexOf("://");
    auto rest = start < 0 ? url : url[start + 3 .. $];
    const end = rest.indexOf('/');
    return end < 0 ? rest : rest[0 .. end];
}

/// A wire for tests: it answers from what it is given and keeps what it was asked.
version (unittest) final class TestWire : Wire
{
    Ask[] asked;
    Answer delegate(Ask) answer;

    Answer send(Ask ask)
    {
        asked ~= ask;
        if (answer is null) throw new ForgeError("no answer from " ~ hostOf(ask.url) ~ ": nothing is listening");
        return answer(ask);
    }
}

unittest
{
    assert(hostOf("https://api.github.com/repos/a/b") == "api.github.com" && hostOf("api.github.com") == "api.github.com");
    auto wire = new TestWire;
    wire.answer = (Ask a) => Answer(200, ["etag": `"x"`], a.method ~ " " ~ a.url);
    assert(wire.send(Ask("GET", "https://forge.test/a")).body == "GET https://forge.test/a" && wire.asked.length == 1 && wire.send(Ask.init).header("etag") == `"x"`);

    // The network itself, when asked for: a public page that needs no sign-in.
    import std.process : environment;

    if (environment.get("HEADCOUNT_LIVE_FORGE", null).length)
    {
        import std.stdio : writefln;

        auto got = new Network().send(Ask("GET", "https://api.github.com/zen", ["User-Agent": "headcount", "Accept": "application/vnd.github+json"]));
        writefln("network: status %s, %s bytes, server header: %s", got.status, got.body.length, got.header("server"));
    }
}

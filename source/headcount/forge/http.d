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

    /**
     * Send a request and take its answer as it comes, however long it is. `wanted` sees the status and the
     * headers and says whether the body is to be read; if so each part of it goes to `part` in turn. What
     * either of them throws ends the request and is thrown on. The limit of the request does not apply.
     */
    void stream(Ask ask, scope bool delegate(const Answer head) wanted, scope void delegate(const(ubyte)[]) part);
}

/// The network.
final class Network : Wire
{
    Answer send(Ask ask)
    {
        import std.string : toLower;
        import std.uni : toUpper;
        import vibe.http.client : requestHTTP;
        import vibe.http.common : httpMethodFromString;
        import vibe.stream.operations : readAll;

        Answer answer;
        auto settings = settingsFor(ask);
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

    void stream(Ask ask, scope bool delegate(const Answer head) wanted, scope void delegate(const(ubyte)[]) part)
    {
        import std.string : toLower;
        import std.uni : toUpper;
        import vibe.http.client : requestHTTP;
        import vibe.http.common : httpMethodFromString;

        auto settings = settingsFor(ask);
        // What the caller's own delegates throw is theirs, and is not put down to the network.
        Exception theirs;
        try
        {
            requestHTTP(ask.url, (scope req) {
                req.method = httpMethodFromString(ask.method.toUpper);
                foreach (name, value; ask.headers) req.headers[name] = value;
            }, (scope res) {
                Answer head;
                head.status = res.statusCode;
                foreach (name, value; res.headers.byKeyValue) head.headers[name.toLower] = value;
                try
                {
                    if (!wanted(head)) return;
                }
                catch (Exception e)
                {
                    theirs = e;
                    return;
                }
                auto buffer = new ubyte[](64 * 1024);
                auto reader = res.bodyReader;
                while (!reader.empty)
                {
                    const most = reader.leastSize;
                    auto got = buffer[0 .. most < buffer.length ? cast(size_t) most : buffer.length];
                    reader.read(got);
                    try part(got);
                    catch (Exception e)
                    {
                        theirs = e;
                        // The rest is not wanted, and the connection with it.
                        res.disconnect();
                        return;
                    }
                }
            }, settings);
        }
        catch (Exception e)
        {
            if (theirs is null) throw new ForgeError("no answer from " ~ hostOf(ask.url) ~ ": " ~ e.msg);
        }
        if (theirs !is null) throw theirs;
    }
}

private auto settingsFor(const Ask ask)
{
    import vibe.http.client : HTTPClientSettings;
    import headcount.forge.trust : checkPeers;

    auto settings = new HTTPClientSettings;
    settings.connectTimeout = ask.timeout;
    settings.readTimeout = ask.timeout;
    settings.tlsContextSetup = (context) @safe nothrow { checkPeers(context); };
    return settings;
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

    // The body comes in two parts, as a long one would in several.
    void stream(Ask ask, scope bool delegate(const Answer head) wanted, scope void delegate(const(ubyte)[]) part)
    {
        const whole = send(ask);
        if (!wanted(Answer(whole.status, cast(string[string]) whole.headers.dup))) return;
        const bytes = cast(const(ubyte)[]) whole.body;
        if (bytes.length > 1) part(bytes[0 .. $ / 2]);
        if (bytes.length) part(bytes[bytes.length > 1 ? $ / 2 : 0 .. $]);
    }
}

unittest
{
    assert(hostOf("https://api.github.com/repos/a/b") == "api.github.com" && hostOf("api.github.com") == "api.github.com");
    auto wire = new TestWire;
    wire.answer = (Ask a) => Answer(200, ["etag": `"x"`], a.method ~ " " ~ a.url);
    assert(wire.send(Ask("GET", "https://forge.test/a")).body == "GET https://forge.test/a" && wire.asked.length == 1 && wire.send(Ask.init).header("etag") == `"x"`);
}

// The network takes an answer from the host it asked, vouched for by an authority that is trusted, and from no other.
unittest
{
    import core.time : msecs;
    import std.algorithm : canFind, count;
    import std.conv : to;
    import std.file : mkdirRecurse, rmdirRecurse, tempDir;
    import std.path : buildPath;
    import std.uuid : randomUUID;
    import vibe.core.core : sleep;
    import vibe.core.log : deregisterLogger, Logger, LogLevel, registerLogger;
    import vibe.core.net : resolveHost;
    import vibe.http.server : HTTPServerRequest, HTTPServerResponse, HTTPServerSettings, listenHTTP;
    import vibe.stream.tls : createTLSContext, TLSContextKind;

    import headcount.forge.trust : TestCertificate, trustOnly;

    const dir = buildPath(tempDir, "headcount-trust-" ~ randomUUID().toString[0 .. 8]);
    mkdirRecurse(dir);
    scope (exit) rmdirRecurse(dir);
    auto known = TestCertificate.authority("Known"), unknown = TestCertificate.authority("Unknown");
    auto good = known.vouch("localhost"), other = known.vouch("elsewhere.test"), forged = unknown.vouch("localhost");
    scope (exit) foreach (c; [known, unknown, good, other, forged]) c.free();
    auto distrust = trustOnly(known);
    scope (exit) distrust();

    // Why the client turned a server down is told to that server, which logs it.
    static final class Overheard : Logger
    {
        string said;
        override void put(scope const(char)[] text) @safe { said ~= text; }
    }
    auto overheard = new Overheard;
    overheard.minLevel = LogLevel.error;
    auto listening = (() @trusted => cast(shared Logger) overheard)();
    registerLogger(listening);
    scope (exit) deregisterLogger(listening);

    // Ask a server that shows a certificate, both ways. What each says, or why it was refused; `reached` counts the requests it got.
    static size_t reached; // a variable of the function's own, kept by the server, has this compiler lose what `ask` returns
    string[2] ask(TestCertificate shown)
    {
        shown.write(buildPath(dir, "certificate.pem"), buildPath(dir, "key.pem"));
        auto settings = new HTTPServerSettings;
        settings.port = 0;
        settings.bindAddresses = [resolveHost("localhost").toAddressString]; // some systems say ::1
        settings.tlsContext = createTLSContext(TLSContextKind.server);
        settings.tlsContext.useCertificateChainFile(buildPath(dir, "certificate.pem"));
        settings.tlsContext.usePrivateKeyFile(buildPath(dir, "key.pem"));
        auto listener = listenHTTP(settings, (scope HTTPServerRequest req, scope HTTPServerResponse res) @safe {
            reached++;
            res.writeBody("token " ~ req.headers.get("Authorization", ""));
        });
        scope (exit) listener.stopListening();
        scope (exit) sleep(20.msecs); // for the server to have heard the end of it
        auto what = Ask("GET", "https://localhost:" ~ listener.bindAddresses[0].port.to!string ~ "/", ["Authorization": "secret"]);
        string[2] said;
        try said[0] = new Network().send(what).body;
        catch (ForgeError e) said[0] = e.msg;
        try new Network().stream(what, (head) => head.status == 200, (part) { said[1] ~= cast(const(char)[]) part; });
        catch (ForgeError e) said[1] = e.msg;
        return said;
    }

    foreach (said; ask(good)) assert(said == "token secret", said);
    assert(reached == 2);
    foreach (said; ask(other)) assert(said.canFind("Peer failed the certificate validation: 50"), said); // named another host
    overheard.said = null;
    foreach (said; ask(forged)) assert(said.canFind("Connecting TLS tunnel"), said);
    assert(overheard.said.count("alert unknown ca") == 2, overheard.said);
    assert(reached == 2); // a refused server is not sent the token
}

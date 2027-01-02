/**
 * The requests a forge's API is asked over HTTPS, and what comes back.
 *
 * A forge backend builds an `Ask` and reads an `Answer`; what carries them is a `Wire`. The one that goes to
 * the network waits for the answer, so whoever calls it is on a thread that may wait. Tests put a wire of
 * their own in its place and no test touches the network.
 */
module headcount.forge.http;

import core.time : Duration, seconds;
import std.socket : AddressFamily;

import vibe.core.net : NetworkAddress;
import vibe.http.client : HTTPClientSettings;
import vibe.inet.url : URL;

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
    bool publicOnly; /// go nowhere but to a public address of the internet: for a host that somebody else named
}

/// The host of a request that may only go to a public address has another one. Nothing was sent.
final class NotPublic : ForgeError
{
    this(string msg, string file = __FILE__, size_t line = __LINE__)
    {
        super(msg, file, line);
    }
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
    version (unittest) NetworkAddress delegate(string host) lookup; // what the names of hosts stand for in a test

    Answer send(Ask ask)
    {
        import std.string : toLower;
        import std.uni : toUpper;
        import vibe.http.client : requestHTTP;
        import vibe.http.common : httpMethodFromString;
        import vibe.stream.operations : readAll;

        Answer answer;
        auto settings = settingsFor(ask);
        auto to = destination(ask, settings);
        try
        {
            requestHTTP(to, (scope req) {
                req.method = httpMethodFromString(ask.method.toUpper);
                if (ask.publicOnly) req.headers["Host"] = hostOf(ask.url);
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
        auto to = destination(ask, settings);
        // What the caller's own delegates throw is theirs, and is not put down to the network.
        Exception theirs;
        try
        {
            requestHTTP(to, (scope req) {
                req.method = httpMethodFromString(ask.method.toUpper);
                if (ask.publicOnly) req.headers["Host"] = hostOf(ask.url);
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

    // Where a request goes. One for public addresses only has its host looked up here, once, and goes to the very address that was found good:
    // looked up again, the name could stand for another. The certificate must still be for the name.
    private URL destination(const Ask ask, HTTPClientSettings settings)
    {
        import vibe.core.net : resolveHost;

        try
        {
            auto url = URL(ask.url);
            if (!ask.publicOnly) return url;
            NetworkAddress found;
            version (unittest) found = lookup is null ? resolveHost(url.host, AddressFamily.UNSPEC, true, ask.timeout) : lookup(url.host);
            else found = resolveHost(url.host, AddressFamily.UNSPEC, true, ask.timeout);
            if (!leadsOut(found)) throw new NotPublic(hostOf(ask.url) ~ " is not at a public address");
            settings.tlsPeerName = url.host;
            url.host = found.toAddressString;
            return url;
        }
        catch (ForgeError e) throw e;
        catch (Exception e) throw new ForgeError("no answer from " ~ hostOf(ask.url) ~ ": " ~ e.msg);
    }
}

private bool leadsOut(const NetworkAddress address) @trusted
{
    if (address.family == AddressFamily.INET) return isPublic((cast(const(ubyte)*) &address.sockAddrInet4.sin_addr)[0 .. 4]);
    return address.family == AddressFamily.INET6 && isPublic((cast(const(ubyte)*) &address.sockAddrInet6.sin6_addr)[0 .. 16]);
}

/// Whether an address, its 4 or 16 bytes, is one of the public internet: not of this computer, a private network, a link, a group, or kept for something else.
bool isPublic(const(ubyte)[] address) pure nothrow
{
    static struct Block
    {
        ubyte[4] start;
        uint bits;
    }

    static bool within(const(ubyte)[] address, const Block block)
    {
        foreach (bit; 0 .. block.bits)
            if (((address[bit / 8] ^ block.start[bit / 8]) >> (7 - bit % 8)) & 1) return false;
        return true;
    }

    static immutable v4 = [Block([0, 0, 0, 0], 8), Block([10, 0, 0, 0], 8), Block([100, 64, 0, 0], 10), Block([127, 0, 0, 0], 8), Block([169, 254, 0, 0], 16),
        Block([172, 16, 0, 0], 12), Block([192, 0, 0, 0], 24), Block([192, 0, 2, 0], 24), Block([192, 88, 99, 0], 24), Block([192, 168, 0, 0], 16),
        Block([198, 18, 0, 0], 15), Block([198, 51, 100, 0], 24), Block([203, 0, 113, 0], 24), Block([224, 0, 0, 0], 3)];
    // Of the public 2000::/3, what is for protocols and documents, and what carries an IPv4 address inside.
    static immutable v6 = [Block([0x20, 0x01, 0x00, 0x00], 23), Block([0x20, 0x01, 0x0d, 0xb8], 32), Block([0x20, 0x02, 0x00, 0x00], 16), Block([0x3f, 0xff, 0x00, 0x00], 20)];

    if (address.length != 4 && (address.length != 16 || !within(address, Block([0x20, 0, 0, 0], 3)))) return false;
    foreach (block; address.length == 4 ? v4 : v6)
        if (within(address, block)) return false;
    return true;
}

private auto settingsFor(const Ask ask)
{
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

// A request for public addresses only reaches nothing else, whatever its host is called and whatever that name stands for.
unittest
{
    import core.time : msecs;
    import std.conv : to;
    import std.exception : collectException;
    import vibe.core.core : sleep;
    import vibe.core.net : listenTCP, resolveHost, TCPConnection;

    static NetworkAddress at(string ip) => resolveHost(ip, AddressFamily.UNSPEC, false);
    foreach (ip; ["1.1.1.1", "9.255.255.255", "11.0.0.1", "100.63.255.255", "100.128.0.1", "172.15.0.1", "172.32.0.1", "192.167.1.1", "192.169.1.1", "223.255.255.255", "2606:4700::1111", "2a00::1"])
        assert(leadsOut(at(ip)), ip);
    const inside = ["0.0.0.0", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.9.9.9", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.1",
        "192.168.0.1", "198.18.0.1", "198.19.255.255", "203.0.113.9", "224.0.0.1", "255.255.255.255", "::", "::1", "::ffff:10.0.0.1", "::ffff:1.1.1.1", "64:ff9b::a00:1", "fc00::1", "fd12::1", "fe80::1",
        "fec0::1", "ff02::1", "2001::1", "2001:db8::1", "2002:a00:1::1"];
    foreach (ip; inside) assert(!leadsOut(at(ip)), ip);

    static size_t connections;
    auto listener = listenTCP(0, (TCPConnection c) @safe nothrow { connections++; c.close(); }, "127.0.0.1");
    scope (exit) listener.stopListening();
    const port = ":" ~ listener.bindAddress.port.to!string;
    auto network = new Network;
    void refused(string host)
    {
        auto ask = Ask("POST", "https://" ~ host ~ port ~ "/", null, "secret");
        ask.publicOnly = true;
        assert(collectException!NotPublic(network.send(ask)) !is null, host);
        assert(collectException!NotPublic(network.stream(ask, (head) => true, (part) {})) !is null, host);
    }

    foreach (host; ["127.0.0.1", "localhost", "10.0.0.1", "169.254.169.254"]) refused(host);
    foreach (ip; inside)
    {
        network.lookup = (string host) => at(ip);
        refused("inside.example");
    }
    sleep(20.msecs);
    assert(connections == 0);
    // Without that it goes there: it is what stopped the others.
    network.lookup = null;
    assert(collectException!ForgeError(network.send(Ask("GET", "https://127.0.0.1" ~ port ~ "/"))) !is null);
    assert(connections == 1);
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

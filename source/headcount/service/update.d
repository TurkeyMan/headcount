/**
 * Bringing a new version of the server to an installation, from the server that runs there.
 *
 * An archive comes from the project's releases or is handed over. It must have the SHA-256 it is said to have,
 * and the program in it must run here and say which version it is. Only then is it put in the slot that is not in
 * use (`headcount.service.slots`), to be tried when the server is next started. Nothing about the running server
 * changes before that. The databases are copied by the service, just before the new version is first run.
 */
module headcount.service.update;

import core.time : hours, minutes;
import std.datetime.systime : SysTime;
import std.file : exists;
import std.path : buildPath;

import vibe.data.json : Json, parseJsonString;

import headcount.background : background;
import headcount.company.types : fail;
import headcount.db : timestamp;
import headcount.forge.http : Answer, Ask, Wire;
import headcount.service.slots : clear, PROGRAM, replace, Slots;

/// Where releases are looked for.
enum RELEASES = "https://api.github.com/repos/TurkeyMan/headcount/releases/";

// How the archives for this system end.
version (Windows) private enum FOR_HERE = "-windows-x64.zip";
else version (AArch64) private enum FOR_HERE = "-linux-arm64.tar.gz";
else private enum FOR_HERE = "-linux-x64.tar.gz";

/// What the server does about new releases by itself: fetch them and restart into them, only look for them, or nothing.
enum Automatic : string
{
    install = "install",
    tell = "tell",
    off = "off",
}

// How long after its start the server first looks for a release by itself, and how often from then on.
private enum FIRST_LOOK = 5.minutes, LOOK_EVERY = 6.hours;
// How long a version that is in place waits for a moment in which no agent works.
private enum RESTART_WITHIN = 4.hours;

/// The longest archive taken.
enum LARGEST = 500 * 1024 * 1024;

/// A version that was released, with its archive for this system.
struct Release
{
    string version_;
    string publishedAt;
    string page; /// where people read about it
    string archive; /// where it is fetched
    string sha256;
}

/// Whether one version comes after another: by its numbers, and a finished one after its own drafts ("1.2.0-rc1").
bool newer(string one, string other)
{
    import std.string : indexOf;

    static int[3] numbers(string text)
    {
        int[3] n;
        size_t at;
        foreach (c; text)
        {
            if (c == '.')
            {
                if (++at == n.length) break;
            }
            else if (c < '0' || c > '9' || n[at] > 99_999_999) break;
            else n[at] = n[at] * 10 + (c - '0');
        }
        return n;
    }

    const a = numbers(one), b = numbers(other);
    foreach (i; 0 .. a.length)
        if (a[i] != b[i]) return a[i] > b[i];
    return one.indexOf('-') < 0 && other.indexOf('-') >= 0;
}

/// Read what the forge says about a release. Throws when it holds nothing for this system.
Release releaseFrom(string said)
{
    import std.algorithm : endsWith, startsWith;

    static string text(Json from, string key)
    {
        if (from.type != Json.Type.object) return null;
        auto value = from[key];
        return value.type == Json.Type.string ? value.get!string : null;
    }

    auto json = parseJsonString(said);
    Release release = {version_: text(json, "tag_name"), publishedAt: text(json, "published_at"), page: text(json, "html_url")};
    if (release.version_.startsWith("v")) release.version_ = release.version_[1 .. $];
    auto assets = json["assets"];
    if (assets.type == Json.Type.array)
        foreach (asset; assets.byValue)
        {
            const digest = text(asset, "digest");
            if (!text(asset, "name").endsWith(FOR_HERE) || !digest.startsWith("sha256:")) continue;
            // Not "browser_download_url": github.com answers that with a header too long for the HTTP client, which then gives up.
            release.archive = text(asset, "url");
            release.sha256 = digest["sha256:".length .. $];
            return release;
        }
    fail("Version " ~ release.version_ ~ " has no archive for this system yet.");
    assert(0);
}

final class Updates
{
    private immutable string root, running;
    private Wire wire;
    // Shared with the thread that works, under this object's lock.
    private string doing, trouble, checkedAt;
    private Release latest;
    // What is done without being asked. Only the server's own thread uses these.
    private Automatic mode = Automatic.tell;
    private string[] declined; // the versions given up or gone back from: none of them is fetched again by itself
    private SysTime lookAt, restartBy;
    private string planned; // the version the server will restart into by itself

    /// `root` is where the service is installed, and `running` the version this server is.
    this(string root, string running, Wire wire)
    {
        this.root = root;
        this.running = running;
        this.wire = wire;
        recall();
        // The service forgets which one it gave up as soon as it tries another.
        decline(new Slots(root).rejected);
    }

    /// What there is to know, for the server's administrators.
    Json state()
    {
        static Json orNull(string text) => text.length ? Json(text) : Json(null);

        auto slots = new Slots(root);
        auto j = Json.emptyObject;
        j["version"] = running;
        const waiting = slots.waiting;
        j["trying"] = slots.trying != 0;
        // The version that would run after a restart, when it is not this one.
        j["staged"] = orNull(waiting && !slots.trying ? slots.versionOf(waiting) : null);
        j["previous"] = orNull(slots.trying ? slots.versionOf(slots.good) : waiting ? null : slots.before);
        j["rejected"] = orNull(slots.rejected);
        synchronized (this)
        {
            j["doing"] = orNull(doing);
            j["error"] = orNull(trouble);
            j["checked_at"] = orNull(checkedAt);
            j["latest"] = latest.version_.length ? Json(["version": Json(latest.version_), "newer": Json(newer(latest.version_, running)),
                "published_at": orNull(latest.publishedAt), "page": orNull(latest.page)]) : Json(null);
        }
        j["automatic"] = cast(string) mode;
        j["restart"] = planned.length && j["staged"] == planned ? Json(["version": Json(planned), "at_latest": Json(timestamp(restartBy))]) : Json(null);
        return j;
    }

    /// Choose what the server does about new releases by itself. A restart it had planned is called off unless it is to install them.
    void automatic(string asked)
    {
        import std.algorithm : canFind;
        import std.traits : EnumMembers;

        if (![EnumMembers!Automatic].canFind!(m => m == asked)) fail("Choose install, tell or off.");
        mode = cast(Automatic) asked;
        if (mode != Automatic.install) planned = null;
        remember();
        // It looks at once, and not only when it would have next.
        lookAt = SysTime(1);
    }

    /**
     * Do what is due without being asked: look for a release, or fetch it. The server calls this every minute or so,
     * and says whether an agent is in the middle of a turn. Returns the version to restart into now; null when
     * there is none, or it can wait for the agents.
     */
    string pass(SysTime now, bool working)
    {
        if (mode == Automatic.off) return null;
        if (lookAt == SysTime.init) lookAt = now + FIRST_LOOK;
        auto slots = new Slots(root);
        if (slots.trying) return null;
        const staged = slots.waiting ? slots.versionOf(slots.waiting) : null;
        bool busy;
        synchronized (this) busy = doing.length != 0;
        if (now >= lookAt && !busy)
        {
            lookAt = now + LOOK_EVERY;
            // What is in place already, perhaps by somebody's choice, is not replaced.
            if (mode == Automatic.install && !staged.length && !slots.troubled) fetchNewer(declined.idup);
            else check();
        }
        if (mode != Automatic.install) return null;
        if (staged != planned)
        {
            planned = staged;
            restartBy = now + RESTART_WITHIN;
        }
        return planned.length && (!working || now >= restartBy) ? planned : null;
    }

    // Put the latest release in place if it is newer than this server and not one of those declined.
    private void fetchNewer(immutable string[] declined)
    {
        import std.algorithm : canFind;

        begin("Looking for a new version", {
            const release = look(null);
            if (!newer(release.version_, running) || declined.canFind(release.version_)) return;
            synchronized (this) doing = "Fetching version " ~ release.version_;
            const file = fetch(release);
            scope (exit) forget(file);
            put(file, release.sha256);
        });
    }

    private string choices() const => buildPath(root, "versions", "automatic");

    private void decline(string version_)
    {
        import std.algorithm : canFind;

        if (!version_.length || declined.canFind(version_)) return;
        declined ~= version_;
        remember();
    }

    private void remember()
    {
        import std.algorithm : map;
        import std.array : join;

        replace(choices, "mode=" ~ mode ~ "\n" ~ declined.map!(v => "declined=" ~ v ~ "\n").join);
    }

    private void recall()
    {
        import std.algorithm : findSplit;
        import std.file : readText;
        import std.string : lineSplitter;

        if (!choices.exists) return;
        foreach (line; readText(choices).lineSplitter)
        {
            const parts = line.findSplit("=");
            if (parts[0] == "declined") declined ~= parts[2];
            else if (parts[0] == "mode" && (parts[2] == Automatic.install || parts[2] == Automatic.off)) mode = cast(Automatic) parts[2];
        }
    }

    /// Look for the latest release.
    void check()
    {
        begin("Looking for a new version", { look(null); });
    }

    /// Fetch a release and put it in place; the latest one when no version is named.
    void install(string wanted)
    {
        import std.algorithm : all;
        import std.ascii : isAlphaNum;

        if (!wanted.all!(c => c.isAlphaNum || c == '.' || c == '-')) fail("There is no version \"" ~ wanted ~ "\".");
        new Slots(root).mayUpdate();
        begin("Fetching " ~ (wanted.length ? "version " ~ wanted : "the latest version"), {
            const release = look(wanted);
            const file = fetch(release);
            scope (exit) forget(file);
            put(file, release.sha256);
        });
    }

    /// Put an archive in place that was handed over whole.
    void take(string archive, string sha256)
    {
        import std.file : write;

        new Slots(root).mayUpdate();
        begin("Unpacking the archive", {
            const file = buildPath(root, "versions", "archive");
            write(file, archive);
            scope (exit) forget(file);
            put(file, sha256);
        });
    }

    /// Have the version before this one run after the next restart.
    void goBack()
    {
        synchronized (this)
            if (doing.length) fail(doing ~ " is not finished yet.");
        new Slots(root).goBack();
        decline(running);
    }

    /// Check an archive on this computer and put it in place. Returns its version. Waits until it is done.
    string put(string file, string sha256)
    {
        import std.algorithm : startsWith;
        import std.digest : LetterCase, toHexString;
        import std.digest.sha : SHA256;
        import std.file : mkdirRecurse;
        import std.stdio : File;
        import std.string : lineSplitter, strip, toLower;
        import headcount.process : run;

        SHA256 hash;
        foreach (part; File(file, "rb").byChunk(1 << 20)) hash.put(part);
        const digest = hash.finish();
        if (sha256.length && digest.toHexString!(LetterCase.lower) != sha256.strip.toLower)
            fail("The archive is not the one meant, or was damaged on the way: its SHA-256 is " ~ digest.toHexString!(LetterCase.lower).idup ~ ".");

        auto slots = new Slots(root);
        slots.mayUpdate();
        const place = slots.workspace;
        clear(place);
        mkdirRecurse(place);
        scope (exit) clear(place);
        version (Windows)
        {
            import std.process : environment;

            // Windows brings one that reads zip files too; another by that name may come first in the path.
            const tar = buildPath(environment.get("SystemRoot", `C:\Windows`), "System32", "tar.exe");
        }
        else enum tar = "tar";
        const unpacked = run([tar, "-C", place, "-xf", file]);
        if (unpacked.status) fail("The archive could not be unpacked: " ~ unpacked.output.strip);
        const folder = buildPath(place, "headcount"), program = buildPath(folder, PROGRAM);
        if (!program.exists) fail("The archive holds no server for this system.");
        // It tells its version only if it runs here at all, with this processor and these libraries.
        string version_;
        const ran = run([program, "version"]);
        foreach (line; ran.output.lineSplitter)
            if (line.startsWith("headcount ")) version_ = line["headcount ".length .. $].strip;
        if (ran.status || !version_.length) fail("The server in the archive does not run here: " ~ ran.output.strip);
        slots.stage(folder, version_);
        return version_;
    }

    // Do something on another thread, one at a time, and keep what went wrong with it.
    private void begin(string what, void delegate() job)
    {
        synchronized (this)
        {
            if (doing.length) fail(doing ~ " is not finished yet.");
            doing = what;
            trouble = null;
        }
        background({
            string wrong;
            try job();
            catch (Exception e) wrong = e.msg;
            synchronized (this)
            {
                doing = null;
                trouble = wrong;
            }
        });
    }

    private Release look(string wanted)
    {
        import std.datetime.systime : Clock;
        import std.datetime.timezone : UTC;

        const answer = wire.send(Ask("GET", RELEASES ~ (wanted.length ? "tags/v" ~ wanted : "latest"), ["User-Agent": "headcount", "Accept": "application/vnd.github+json"]));
        if (answer.status == 404) fail(wanted.length ? "There is no version " ~ wanted ~ "." : "No version has been released yet.");
        if (answer.status != 200) fail("GitHub did not say which versions there are: it answered " ~ statusText(answer.status) ~ ".");
        const release = releaseFrom(answer.body);
        if (!wanted.length)
            synchronized (this)
            {
                latest = release;
                checkedAt = timestamp(Clock.currTime(UTC()));
            }
        return release;
    }

    // Fetch the archive of a release into a file, and return its name.
    private string fetch(const Release release)
    {
        import std.algorithm : startsWith;
        import std.stdio : File;

        const file = buildPath(root, "versions", "archive");
        auto to = File(file, "wb");
        scope (failure) forget(file);
        scope (exit) to.close();
        string from = release.archive;
        // The forge sends on to where it keeps its files. The archive is known by its SHA-256, wherever it comes from.
        foreach (hop; 0 .. 4)
        {
            if (!from.startsWith("https://")) break;
            string onward;
            int status;
            size_t length;
            // Without this "Accept" the API describes the file instead of sending it.
            wire.stream(Ask("GET", from, ["User-Agent": "headcount", "Accept": "application/octet-stream"]), (const Answer head) {
                status = head.status;
                if (status >= 300 && status < 400) onward = head.header("location");
                return status == 200;
            }, (const(ubyte)[] part) {
                length += part.length;
                if (length > LARGEST) fail("The archive is too long.");
                to.rawWrite(part);
            });
            if (status == 200) return file;
            if (!onward.length) fail("The archive could not be fetched: the answer was " ~ statusText(status) ~ ".");
            from = onward;
        }
        fail("The archive could not be fetched: it was sent on too often, or to where it would not come safely.");
        assert(0);
    }
}

private string statusText(int status)
{
    import std.conv : to;

    return status.to!string;
}

private void forget(string file) nothrow
{
    import std.file : remove;

    try
        if (file.exists) remove(file);
    catch (Exception) {}
}

/// What `headcount backup` writes before the folder it copied to.
enum COPIED = "The databases are copied to ";

/// The file beside copies that says where each belongs: a database that is ruined cannot be opened to learn which it was.
private enum PLACES = "places.json";

/// The file beside copies that are being put back. It holds what the names of the databases they replace end in.
private enum RESTORING = "restoring";

/// Called as a database is about to be replaced, to have a test fail there.
version (unittest) package void delegate(string path) beforeLastMove;

/// Copy databases into a new folder below `into`, named for the version about to come, and keep only the last few such folders. Returns the new one.
string copyAside(const string[string] databases, string into, string version_)
{
    import std.algorithm : filter, map, sort;
    import std.array : array;
    import std.file : dirEntries, getAttributes, mkdirRecurse, setAttributes, SpanMode, write;
    import std.datetime.systime : Clock;
    import std.path : baseName;
    import std.algorithm : startsWith;
    import headcount.db : DB;

    enum KEPT = 3;
    // The date comes first, so that the names sort by age.
    const now = Clock.currTime;
    const folder = buildPath(into, "update-" ~ now.toISOString[0 .. 15] ~ "-before-" ~ version_);
    clear(folder);
    mkdirRecurse(folder);
    scope (failure) clear(folder);
    // They hold what the databases hold, and are for nobody whom those are not for.
    version (Posix)
    {
        import std.conv : octal;

        setAttributes(folder, octal!700);
    }
    auto places = Json.emptyObject;
    foreach (name, path; databases)
    {
        DB.copyFile(path, buildPath(folder, name));
        version (Posix) setAttributes(buildPath(folder, name), getAttributes(path));
        places[name] = path;
    }
    write(buildPath(folder, PLACES), places.toPrettyString);
    auto all = dirEntries(into, SpanMode.shallow).filter!(e => e.isDir && e.name.baseName.startsWith("update-")).map!(e => e.name).array;
    all.sort();
    if (all.length > KEPT)
        foreach (old; all[0 .. $ - KEPT]) clear(old);
    return folder;
}

/// Where the databases copied to a folder belong, by the names of the copies. None of them is opened. Throws when it is not such a folder.
string[string] placesOf(string from)
{
    import std.file : readText;

    const list = buildPath(from, PLACES);
    if (!list.exists) fail("There are no copies of a server's databases in " ~ from ~ ".");
    string[string] databases;
    foreach (string name, place; parseJsonString(readText(list)).byKeyValue) databases[name] = place.get!string;
    return databases;
}

/**
 * Put databases back as they were copied to a folder, while no server has them open. Those they take the place of
 * stay beside them, named for that folder. When this was cut short it is done again from the start, and what stood
 * there the first time is still what stays.
 */
void putBack(string from)
{
    import std.algorithm : any;
    import std.conv : to;
    import std.file : copy, readText, remove, rename;
    import std.path : baseName;
    import std.stdio : File;
    import std.typecons : Yes;
    import headcount.service.slots : replace;

    const databases = placesOf(from);
    // One that was left running by a service that died finishes first.
    auto only = File(buildPath(from, "restore.lock"), "wb");
    only.lock();
    foreach (name, path; databases)
        if (!buildPath(from, name).exists) fail("There is no copy of " ~ name ~ " in " ~ from ~ ".");
    const begun = buildPath(from, RESTORING);
    if (!begun.exists)
    {
        // The same copies may have been put back before. What was replaced then is not lost either.
        const plain = ".replaced-" ~ from.baseName;
        string ending = plain;
        for (int n = 2; databases.byValue.any!(path => (path ~ ending).exists); n++) ending = plain ~ "-" ~ n.to!string;
        replace(begun, ending);
    }
    const ending = readText(begun);
    foreach (name, path; databases)
    {
        const aside = path ~ ending, fresh = path ~ ".new";
        copy(buildPath(from, name), fresh, Yes.preserveAttributes);
        File(fresh, "r+b").sync();
        // The database is moved last, so that once it is aside all of it is. What is there after that came from here, or from
        // nobody who should have been writing. Its journal goes first: one left beside another database would be read into it.
        const moved = aside.exists;
        foreach (part; ["-wal", "-shm", ""])
            if ((path ~ part).exists)
            {
                if (!moved) rename(path ~ part, aside ~ part);
                else if (part.length) remove(path ~ part);
            }
        version (unittest)
            if (beforeLastMove !is null) beforeLastMove(path);
        rename(fresh, path);
    }
    remove(begun);
}

version (unittest)
{
    // An archive whose program says its version. A script does on POSIX; Windows runs only a real program by that name, so there
    // the tests end at one that is none.
    private string pack(string root, string script)
    {
        import std.file : mkdirRecurse, read, write;
        import headcount.process : run;

        const from = buildPath(root, "from");
        clear(from);
        mkdirRecurse(buildPath(from, "headcount"));
        const program = buildPath(from, "headcount", PROGRAM);
        write(program, script);
        const file = buildPath(root, "packed" ~ FOR_HERE);
        version (Windows) const made = run([`C:\Windows\System32\tar.exe`, "-C", from, "-a", "-cf", file, "headcount"]);
        else
        {
            import std.conv : octal;
            import std.file : setAttributes;

            setAttributes(program, octal!755);
            const made = run(["tar", "-C", from, "-czf", file, "headcount"]);
        }
        assert(!made.status, made.output);
        return cast(string) read(file);
    }

    private string sum(string of)
    {
        import std.digest : LetterCase, toHexString;
        import std.digest.sha : sha256Of;

        return sha256Of(of).toHexString!(LetterCase.lower).idup;
    }
}

unittest
{
    assert(newer("0.2.0", "0.1.9") && newer("0.10.0", "0.9.9") && newer("1.0", "0.99.99") && newer("1.0.0", "1.0.0-rc1"));
    assert(!newer("0.1.0", "0.1.0") && !newer("0.1.0", "0.1.1") && !newer("1.0.0-rc1", "1.0.0") && !newer("", "0.1.0"));
}

unittest
{
    import core.thread : Thread;
    import core.time : msecs;
    import std.algorithm : canFind, startsWith;
    import std.exception : collectExceptionMsg;
    import std.file : readText, write;
    import headcount.forge.http : TestWire;
    import headcount.service.slots : testFolder;

    const root = testFolder("update");
    scope (exit) clear(root);
    write(buildPath(root, PROGRAM), "first");
    auto slots = new Slots(root);
    slots.install([PROGRAM], "0.1.0");

    auto wire = new TestWire;
    auto updates = new Updates(root, "0.1.0", wire);
    Json done()
    {
        foreach (i; 0 .. 2000)
        {
            auto state = updates.state();
            if (state["doing"].type == Json.Type.null_) return state;
            Thread.sleep(5.msecs);
        }
        assert(0, "it is still at it");
    }

    auto archive = pack(root, "#!/bin/sh\necho headcount 0.2.0\necho SQLite 3\n");
    string listed(string tag, string name, string sha) => `{"tag_name":"` ~ tag ~ `","published_at":"2026-12-24T00:00:00Z","html_url":"https://github.test/r","assets":[{"name":"notes.txt"},{"name":"`
        ~ name ~ `","digest":"sha256:` ~ sha ~ `","url":"https://api.github.test/get","browser_download_url":"https://github.test/page"}]}`;
    Answer[string] web = [RELEASES ~ "latest": Answer(200, null, listed("v0.2.0", "headcount-0.2.0" ~ FOR_HERE, sum(archive))),
        "https://api.github.test/get": Answer(302, ["location": "https://files.test/a"]), "https://files.test/a": Answer(200, null, archive)];
    wire.answer = (Ask ask) {
        // As the API does: it describes a file to whoever does not ask for its bytes.
        if (ask.url == "https://api.github.test/get" && ask.headers.get("Accept", null) != "application/octet-stream") return Answer(200, null, "{}");
        return web.get(ask.url, Answer(404));
    };

    // Looking says what there is and changes nothing.
    updates.check();
    auto state = done();
    assert(state["latest"]["version"] == "0.2.0" && state["latest"]["newer"] == true && state["error"].type == Json.Type.null_ && state["checked_at"].type == Json.Type.string
        && state["version"] == "0.1.0" && state["staged"].type == Json.Type.null_ && state["trying"] == false, state.toString);

    updates.install(null);
    state = done();
    version (Windows) assert(state["error"].get!string.length && !slots.waiting, state.toString);
    else
    {
        assert(state["error"].type == Json.Type.null_ && state["staged"] == "0.2.0", state.toString);
        assert(slots.waiting == 2 && readText(slots.program(2)).startsWith("#!"));
        // Once it is being tried nothing may take its place; the version before it is where it would go back to.
        slots.next();
        state = updates.state();
        assert(state["trying"] == true && state["staged"].type == Json.Type.null_ && state["previous"] == "0.1.0");
        assert(collectExceptionMsg(updates.install(null)).canFind("still being tried"));
        slots.accept(2);
        updates.goBack();
        assert(updates.state()["staged"] == "0.1.0");
        slots.next();
        slots.accept(1);
    }
    // Nothing is left lying about, whatever came of it.
    assert(!slots.workspace.exists && !buildPath(root, "versions", "archive").exists);

    // What is not right goes no further, and why is said.
    string refused(void delegate() ask)
    {
        ask();
        const why = done()["error"].get!string;
        assert(!slots.waiting && !slots.workspace.exists, why);
        return why;
    }

    assert(refused({ updates.take(archive, sum("another")); }).startsWith("The archive is not the one meant, or was damaged on the way"));
    assert(refused({ updates.take("not an archive", null); }).startsWith("The archive could not be unpacked"));
    assert(refused({ updates.take(pack(root, "neither a script nor a program"), null); }).length);
    assert(refused({ updates.install("9.9.9"); }) == "There is no version 9.9.9.");
    assert(collectExceptionMsg(updates.install("../x")) == `There is no version "../x".`);
    web[RELEASES ~ "latest"] = Answer(200, null, listed("v0.3.0", "headcount-0.3.0-another-system.zip", ""));
    assert(refused({ updates.check(); }) == "Version 0.3.0 has no archive for this system yet.");
    web[RELEASES ~ "latest"] = Answer(200, null, listed("v0.3.0", "headcount-0.3.0" ~ FOR_HERE, "00"));
    web["https://api.github.test/get"] = Answer(302, ["location": "http://files.test/a"]);
    assert(refused({ updates.install(null); }).startsWith("The archive could not be fetched"));
    web["https://api.github.test/get"] = Answer(500);
    assert(refused({ updates.install(null); }) == "The archive could not be fetched: the answer was 500.");
    web = null;
    assert(refused({ updates.check(); }) == "No version has been released yet.");
}

// What the server does by itself.
unittest
{
    import core.thread : Thread;
    import core.time : msecs, seconds;
    import std.algorithm : canFind, count;
    import std.datetime.date : DateTime;
    import std.datetime.timezone : UTC;
    import std.exception : collectExceptionMsg;
    import std.file : mkdirRecurse, read, write;
    import headcount.forge.http : TestWire;
    import headcount.service.slots : testFolder;

    const root = testFolder("automatic");
    scope (exit) clear(root);
    write(buildPath(root, PROGRAM), "first");
    auto slots = new Slots(root);
    slots.install([PROGRAM], "0.1.0");

    int looks;
    string tag = "v0.1.0", archive = "none", digest = "00";
    auto wire = new TestWire;
    wire.answer = (Ask ask) {
        if (ask.url == "https://api.github.test/get") return Answer(200, null, archive);
        ++looks;
        return Answer(200, null, `{"tag_name":"` ~ tag ~ `","assets":[{"name":"headcount` ~ FOR_HERE ~ `","digest":"sha256:` ~ digest ~ `","url":"https://api.github.test/get"}]}`);
    };
    auto updates = new Updates(root, "0.1.0", wire);
    Json done()
    {
        foreach (i; 0 .. 2000)
        {
            auto state = updates.state();
            if (state["doing"].type == Json.Type.null_) return state;
            Thread.sleep(5.msecs);
        }
        assert(0, "it is still at it");
    }

    // Unless told otherwise it only looks: a while after it started, and then every few hours.
    auto now = SysTime(DateTime(2026, 1, 1), UTC());
    assert(updates.state()["automatic"] == "tell" && updates.state()["restart"].type == Json.Type.null_);
    assert(updates.pass(now, false) is null && !looks);
    now += 5.minutes;
    tag = "v0.2.0";
    assert(updates.pass(now, false) is null);
    assert(done()["latest"]["newer"] == true && looks == 1 && !slots.waiting);
    updates.pass(now + 5.hours, false);
    done();
    assert(looks == 1);
    now += 6.hours;
    updates.pass(now, false);
    done();
    assert(looks == 2);

    // Told to do nothing it does nothing, and a server started later knows what it was told.
    assert(collectExceptionMsg(updates.automatic("always")) == "Choose install, tell or off.");
    updates.automatic("off");
    updates = new Updates(root, "0.1.0", wire);
    assert(updates.state()["automatic"] == "off" && updates.pass(now + 48.hours, false) is null && looks == 2);

    // Told to install, it fetches at once. What went wrong is kept until the next try.
    updates.automatic("install");
    assert(updates.pass(now, false) is null);
    assert(done()["error"].get!string.canFind("not the one meant") && looks == 3);
    updates.pass(now + 1.hours, false);
    assert(done()["error"].type == Json.Type.string && looks == 3);

    // A version in place waits until no agent works, but not for ever.
    void stage(string version_)
    {
        const folder = buildPath(root, "staged");
        mkdirRecurse(folder);
        write(buildPath(folder, PROGRAM), "it");
        slots.stage(folder, version_);
    }

    // Windows runs no script, so there it is not one that was fetched.
    version (Windows) stage("0.2.0");
    else
    {
        archive = pack(root, "#!/bin/sh\necho headcount 0.2.0\n");
        digest = sum(archive);
        now += 7.hours;
        assert(updates.pass(now, false) is null);
        const fetched = done();
        assert(fetched["staged"] == "0.2.0" && fetched["error"].type == Json.Type.null_ && looks == 4 && cast(string) read(slots.program(2)) == "#!/bin/sh\necho headcount 0.2.0\n", fetched.toString);
        digest = "00";
    }
    assert(updates.pass(now, true) is null);
    auto state = updates.state();
    assert(state["restart"]["version"] == "0.2.0" && state["restart"]["at_latest"] == timestamp(now + 4.hours), state.toString);
    assert(updates.pass(now + 3.hours, true) is null && updates.pass(now + 3.hours, false) == "0.2.0" && updates.pass(now + 4.hours, true) == "0.2.0");
    // Not now, after all: it stays in place, and the server is not restarted by itself.
    updates.automatic("tell");
    assert(updates.state()["restart"].type == Json.Type.null_ && updates.state()["staged"] == "0.2.0" && updates.pass(now + 5.hours, false) is null);
    done();

    // One that was given up is not fetched again, and neither is one somebody went back from. A later one is.
    void looksWith(string running, bool fetches)
    {
        updates = new Updates(root, running, wire);
        updates.automatic("install");
        const before = wire.asked.count!(a => a.url == "https://api.github.test/get");
        updates.pass(now, true);
        done();
        assert((wire.asked.count!(a => a.url == "https://api.github.test/get") > before) == fetches, tag ~ " on " ~ running);
    }

    slots.next();
    slots.giveUp();
    looksWith("0.1.0", false);
    tag = "v0.3.0";
    looksWith("0.1.0", true);
    stage("0.3.0");
    slots.next();
    slots.accept(slots.waiting);
    updates = new Updates(root, "0.3.0", wire);
    updates.goBack();
    slots.next();
    slots.accept(slots.waiting);
    looksWith("0.1.0", false);
    tag = "v0.3.1";
    looksWith("0.1.0", true);
    // That holds for all of them, however many came after.
    stage("0.3.1");
    slots.next();
    slots.giveUp();
    foreach (declined; ["v0.3.1", "v0.3.0", "v0.2.0"])
    {
        tag = declined;
        looksWith("0.1.0", false);
    }
    tag = "v0.3.2";
    looksWith("0.1.0", true);
}

unittest
{
    import std.algorithm : canFind, map, sort;
    import std.array : array;
    import std.file : dirEntries, mkdirRecurse, SpanMode;
    import std.path : baseName;
    import d2sqlite3 : Database;
    import headcount.company.context : CompanyContext;
    import headcount.db : DB;
    import headcount.service.slots : testFolder;

    // The databases are copied while others have them open, what is only in their journal included, and old copies make room.
    const root = testFolder("aside");
    scope (exit) clear(root);
    auto context = new CompanyContext(root);
    const kept = buildPath(root, "backups");
    auto live = new DB(context);
    scope (exit) live.close();
    live.run("CREATE TABLE t(x)");
    live.run("INSERT INTO t VALUES (42)");
    foreach (old; ["update-20250101T000000-before-0.0.1", "update-20250102T000000-before-0.0.2", "update-20250103T000000-before-0.0.3", "mine"])
        mkdirRecurse(buildPath(kept, old));
    const made = copyAside(["one.db": context.dbPath], kept, "0.2.0");
    auto names = dirEntries(kept, SpanMode.shallow).map!(e => e.name.baseName).array.sort.array;
    assert(names.length == 4 && names[0] == "mine" && names[1].canFind("0.0.2") && names[3].canFind("before-0.2.0"));
    assert(made == buildPath(kept, names[3]));
    static long held(string path)
    {
        auto db = Database(path);
        scope (exit) db.close();
        return db.execute("SELECT x FROM t").oneValue!long;
    }

    assert(held(buildPath(made, "one.db")) == 42);

    // They are put back over whatever became of them, what is only in a journal included, and that is kept beside them.
    import std.exception : assertThrown;
    import std.file : copy, readText, remove, rename, write;

    const one = buildPath(root, "one.db"), two = buildPath(root, "two.db");
    copy(buildPath(made, "one.db"), one);
    copy(buildPath(made, "one.db"), two);
    version (Posix)
    {
        import std.conv : octal;
        import std.file : getAttributes, setAttributes;

        setAttributes(one, octal!600);
        setAttributes(two, octal!640);
    }
    const both = copyAside(["one.db": one, "two.db": two], kept, "0.3.0"), aside = ".replaced-" ~ both.baseName;
    assert(placesOf(both).length == 2 && placesOf(both)["one.db"] == one && placesOf(both)["two.db"] == two);
    void changed(string path)
    {
        write(path, "ruined");
        write(path ~ "-wal", "a journal");
    }

    changed(one);
    changed(two);
    assertThrown(putBack(buildPath(kept, "mine")));
    rename(buildPath(both, "two.db"), buildPath(both, "gone.db"));
    assertThrown(putBack(both));
    rename(buildPath(both, "gone.db"), buildPath(both, "two.db"));
    assert(readText(one) == "ruined");
    putBack(both);
    version (Posix)
    {
        assert((getAttributes(both) & octal!777) == octal!700 && (getAttributes(buildPath(both, "one.db")) & octal!777) == octal!600);
        assert((getAttributes(one) & octal!777) == octal!600 && (getAttributes(two) & octal!777) == octal!640);
    }
    assert(held(one) == 42 && held(two) == 42 && readText(one ~ aside) == "ruined" && readText(one ~ aside ~ "-wal") == "a journal" && !exists(one ~ "-wal"));
    // Cut short at any point, it is finished by the next try, and what was replaced is not lost. (The service's own test does that too.)
    changed(one);
    changed(two);
    write(two, "ruined later");
    int moves;
    beforeLastMove = (string) {
        if (++moves == 2) throw new Exception("disk full");
    };
    assertThrown(putBack(both));
    beforeLastMove = null;
    putBack(both);
    assert(held(one) == 42 && held(two) == 42 && readText(one ~ aside) == "ruined" && readText(one ~ aside ~ "-2") == "ruined" && readText(two ~ aside ~ "-2") == "ruined later");
    assert(!exists(one ~ aside ~ "-3") && !exists(one ~ "-wal") && !exists(buildPath(both, RESTORING)));
}
